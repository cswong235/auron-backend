let express = require('express');
let path = require('path');
let app = express();

const { Pool } = require('pg');
require('dotenv').config();
const cors = require('cors');
const { supabase } = require('./supabaseClient');
const { askGroq } = require('./groq');

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
});

app.use(cors());
app.use(express.json());

// Default route
app.get("/", (req, res) => {
    res.sendFile(path.join(__dirname + '/index.html'));
})

// Check that the server is up
app.get('/health', (req, res) => {
    res.json({ status: 'ok' });
});

app.post('/signup', async (req, res) => {
    const { email, password } = req.body;
    const { data, error } = await supabase.auth.signUp({ email, password });
    if(error){
        if(error.message.includes("already registered")){
            return res.status(409).json({ error: "Email already in use." });
        }
        return res.status(400).json({ error: error.message });
    }

    res.status(201).json({ user: data.user, session: data.session });
});

app.post('/login', async (req, res) => {
    // Get the email and password from the input
    const {email, password} = req.body;
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if(error){
        return res.status(401).json({ error: error.message });
    }
    res.json({ session: data.session });
});

async function verifySession(req, res, next){
    const auth = req.headers.authorization;
    if(!auth){
        return res.status(401).end();
    }

    const token = auth.split(" ")[1];
    const { data, error } = await supabase.auth.getUser(token);

    if(error || !data.user){
        return res.status(401).end();
    }

    req.user = {
        userId: data.user.id,
        email: data.user.email,
    };

    next();
}

app.get('/users', verifySession, async (req, res) => {
    // Select all users except for the one you log in as
    const result = await pool.query(`
        SELECT id, username, created_at FROM users
        WHERE id <> $1
    `, [req.user.userId]);
    res.json(result.rows);
});

// Get your profile data
app.get('/profile', verifySession, async (req, res) => {
    const result = await pool.query(`
        SELECT id, username, created_at FROM users
        WHERE id = $1
    `, [req.user.userId]);
    res.json(result.rows[0]);
});

// The currencies the user can pick, the same list as the frontend
const CURRENCIES = ['MYR', 'SGD', 'USD', 'EUR', 'GBP', 'JPY', 'CNY', 'AUD', 'IDR', 'THB'];

// Get the user's settings, plus the rate of their currency so the frontend can show amounts in it
// 1 MYR = rate units of the user's currency
app.get('/settings', verifySession, async (req, res) => {
    const result = await pool.query(`
        SELECT s.*, r.rate
        FROM user_settings s
        LEFT JOIN exchange_rates r ON r.currency = s.default_currency
        WHERE s.user_id = $1
    `, [req.user.userId]);
    res.json(result.rows[0]);
});

// Update the user's settings
// TODO: This only sets the user currency for now, need to add the rest of the settings
app.patch('/settings', verifySession, async (req, res) => {
    const { default_currency } = req.body;
    // Only accept the currencies Auron supports
    if(!CURRENCIES.includes(default_currency)){
        return res.status(400).json({ error: "Invalid currency." });
    }

    const result = await pool.query(`
        UPDATE user_settings
        SET default_currency = $1, updated_at = NOW()
        WHERE user_id = $2
        RETURNING *
    `, [default_currency, req.user.userId]);
    res.json({ message: "Settings updated", result: result.rows[0] });
});

// Reset the user's account back to a brand new user
app.post('/reset', verifySession, async (req, res) => {
    const client = await pool.connect();
    try{
        await client.query('BEGIN');

        // Deleting the plans also deletes their daily budgets,
        // and those delete their expenses and incomes, because of ON DELETE CASCADE
        await client.query(`
            DELETE FROM monthly_plans
            WHERE user_id = $1
        `, [req.user.userId]);

        await client.query(`
            DELETE FROM ai_insights
            WHERE user_id = $1
        `, [req.user.userId]);

        await client.query(`
            UPDATE users
            SET current_streak = 0, highest_streak = 0, updated_at = NOW()
            WHERE id = $1
        `, [req.user.userId]);

        await client.query('COMMIT');
        res.json({ message: "Account reset" });
    }catch(err){
        // Undo everything if any step fails
        await client.query('ROLLBACK');
        throw err;
    }finally{
        client.release();
    }
});

app.get('/ai-consent', verifySession, async (req, res) => {
    const result = await pool.query(`
        SELECT ai_consent_at FROM users
        WHERE id = $1
    `, [req.user.userId]);
    res.json({ ai_consent_at: result.rows[0].ai_consent_at });
});

app.post('/ai-consent', verifySession, async (req, res) => {
    const result = await pool.query(`
        UPDATE users
        SET ai_consent_at = NOW(), updated_at = NOW()
        WHERE id = $1
        RETURNING ai_consent_at
    `, [req.user.userId]);
    res.json({ ai_consent_at: result.rows[0].ai_consent_at });
});

app.get('/ai-insights', verifySession, async (req, res) => {
    const { period, from, to } = req.query;
    if(period !== 'week' && period !== 'month'){
        return res.status(400).json({ error: "Period must be either 'week' or 'month'." });
    }
    if(!from || !to){
        return res.status(400).json({ error: "Date range is missing." });
    }

    const result = await pool.query(`
        SELECT id, period, to_char(period_start, 'YYYY-MM-DD') AS period_start, content, created_at
        FROM ai_insights
        WHERE user_id = $1 AND period = $2 AND period_start BETWEEN $3 AND $4
        ORDER BY period_start DESC
    `, [req.user.userId, period, from, to]);
    res.json(result.rows);
});

// Converts an MYR amount into the user's currency, rounded to 2 decimal places
// rate is how much of the user's currency 1 MYR buys, e.g. "40.00" at 0.25 gives "10.00"
function fromMyr(amountMyr, rate){
    return (Math.round(Number(amountMyr) * rate * 100) / 100).toFixed(2);
}

app.post('/ai-insights', verifySession, async (req, res) => {
    // Destructures request body to get the selected period (weekly or monthly), and the start and end dates
    const { period, start, end } = req.body;
    if(period !== 'week' && period !== 'month'){
        return res.status(400).json({ error: "Period must be either 'week' or 'month'." });
    }
    if(!start || !end){
        return res.status(400).json({ error: "Date range is missing." });
    }

    // Checks if the user has already consented to AI usagem and gets their currency and rate
    const userResult = await pool.query(`
        SELECT u.ai_consent_at, s.default_currency, r.rate
        FROM users u
        JOIN user_settings s ON s.user_id = u.id
        LEFT JOIN exchange_rates r ON r.currency = s.default_currency
        WHERE u.id = $1
    `, [req.user.userId]);
    const user = userResult.rows[0];
    if(user.ai_consent_at === null){
        return res.status(403).json({ error: "Please allow AI insights first." });
    }
    const currency = user.default_currency;
    const rate = Number(user.rate);

    // Selects the total amount of money spent per day, each day's budget + adjustments,
    // and each day's spendings between the start and end dates
    const daysResult = await pool.query(`
        SELECT to_char(d.date, 'YYYY-MM-DD') AS date, d.spent_total,
            p.daily_amount + d.adjustment_total AS budget,
            p.daily_amount + d.adjustment_total - d.spent_total AS remaining
        FROM daily_budgets d
        JOIN monthly_plans p ON d.plan_id = p.id
        WHERE d.user_id = $1 AND d.date BETWEEN $2 AND $3
        ORDER BY d.date
    `, [req.user.userId, start, end]);
    if(daysResult.rows.length === 0){
        return res.status(400).json({ error: "There's no budget data for this period yet." });
    }

    // Fetches different types of expenses and their amounts for each day
    // between the start and end dates
    const expensesResult = await pool.query(`
        SELECT to_char(d.date, 'YYYY-MM-DD') AS date, c.name AS category, e.name,
            e.input_amount, e.input_currency, e.amount_myr
        FROM expenses e
        JOIN daily_budgets d ON e.day_id = d.id
        JOIN categories c ON e.category_id = c.id
        WHERE e.user_id = $1 AND e.deleted_at IS NULL AND d.date BETWEEN $2 AND $3
        ORDER BY d.date
        LIMIT 200
    `, [req.user.userId, start, end]);

    // Prepare the data to give to Groq
    // First state the period and start and end date
    let question = `Period: ${period} from ${start} to ${end}\n\nDaily budgets:\n`;
    // States each day's budget, how much money that was spent for each day and how much money was left
    // The days are stored in MYR, so convert them to the user's currency first
    for(const day of daysResult.rows){
        question += `${day.date}: budget ${fromMyr(day.budget, rate)}, spent ${fromMyr(day.spent_total, rate)}, remaining ${fromMyr(day.remaining, rate)}\n`;
    }
    // States expenses (if any), including dates, categories, names and the amount spent
    question += "\nExpenses:\n";
    if(expensesResult.rows.length === 0){
        question += "No expenses logged.\n";
    }
    for(const expense of expensesResult.rows){
        // Use the amount as it was typed if it's in the user's currency, otherwise convert the MYR amount
        let amount = fromMyr(expense.amount_myr, rate);
        if(expense.input_currency === currency){
            amount = Number(expense.input_amount).toFixed(2);
        }
        question += `${expense.date}, ${expense.category}, ${expense.name}, ${amount}\n`;
    }

    const systemPrompt =
        "You are a friendly budgeting coach for a student who uses a daily budget app. " +
        `All amounts are in ${currency}. Base every point on the data you are given. ` +
        "Reply with JSON only, no other text, in this exact shape: " +
        '{"good_progress": ["..."], "criticism": ["..."], "what_to_improve": ["..."]}. ' +
        "Give 1 to 3 items in each list. Each item is one short sentence.";

    // Used to lock Groq's responses to be in a JSON format
    const responseFormat = {
        type: "json_schema",
        json_schema: {
            name: "spending_insight",
            strict: true,
            schema: {
                type: "object",
                properties: {
                    good_progress: { type: "array", items: { type: "string" } },
                    criticism: { type: "array", items: { type: "string" } },
                    what_to_improve: { type: "array", items: { type: "string" } }
                },
                required: ["good_progress", "criticism", "what_to_improve"],
                additionalProperties: false
            }
        }
    };

    // Asks Groq and verifies if the output is exactly in the JSON format requested
    const reply = await askGroq(systemPrompt, question, responseFormat);
    const content = JSON.parse(reply);
    if(!Array.isArray(content.good_progress) || !Array.isArray(content.criticism) || !Array.isArray(content.what_to_improve)){
        throw new Error("Groq's reply was not in the expected format.");
    }

    // Inserts the generated insight into the database
    const result = await pool.query(`
        INSERT INTO ai_insights (user_id, period, period_start, content)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (user_id, period, period_start)
        DO UPDATE SET content = EXCLUDED.content, created_at = NOW()
        RETURNING id, period, to_char(period_start, 'YYYY-MM-DD') AS period_start, content, created_at
    `, [req.user.userId, period, start, content]);
    res.status(201).json(result.rows[0]);
});

// Get the user's plan for a month, e.g. /monthly-plans/current?month=2026-10-01
// The frontend sends the month so it matches the user's local date
app.get('/monthly-plans/current', verifySession, async (req, res) => {
    const { month } = req.query;
    if(!month){
        return res.status(400).json({ error: "Month is missing." });
    }

    const result = await pool.query(`
        SELECT * FROM monthly_plans
        WHERE user_id = $1 AND month = $2
    `, [req.user.userId, month]);
    // null means the user hasn't set up this month yet
    res.json(result.rows[0] || null);
});

// Get the allowance from the user's latest plan before a month, e.g. /monthly-plans/previous?month=2026-11-01
app.get('/monthly-plans/previous', verifySession, async (req, res) => {
    const { month } = req.query;
    if(!month){
        return res.status(400).json({ error: "Month is missing." });
    }

    const result = await pool.query(`
        SELECT p.allowance_input_amount, p.allowance_input_currency, p.allowance_myr,
            s.default_currency, r.rate
        FROM monthly_plans p
        JOIN user_settings s ON s.user_id = p.user_id
        LEFT JOIN exchange_rates r ON r.currency = s.default_currency
        WHERE p.user_id = $1 AND p.month < $2
        ORDER BY p.month DESC
        LIMIT 1
    `, [req.user.userId, month]);

    // No earlier plan means this is a brand new user
    if(result.rows.length === 0){
        return res.json(null);
    }
    const plan = result.rows[0];

    // Use the allowance as it was typed if it's in the user's currency,
    // otherwise convert the MYR amount at today's rate
    let allowance = Number(plan.allowance_input_amount);
    if(plan.allowance_input_currency !== plan.default_currency){
        allowance = Math.round(Number(plan.allowance_myr) * Number(plan.rate) * 100) / 100;
    }

    res.json({ allowance, currency: plan.default_currency });
});

// Create this month's plan and one daily_budgets row for each day left in the month
// The allowance is typed in the user's currency, but the plan and days are stored in MYR
app.post('/monthly-plans', verifySession, async (req, res) => {
    const userId = req.user.userId;
    const { allowance, currency, budget_mode, daily_amount, today } = req.body;

    if(!allowance || !currency || !budget_mode || !today){
        return res.status(400).json({ error: "One or some fields are empty." });
    }
    if(isNaN(allowance) || allowance <= 0){
        return res.status(400).json({ error: "Invalid allowance value." });
    }
    if(!['auto', 'manual'].includes(budget_mode)){
        return res.status(400).json({ error: "Budget mode must be either 'auto' or 'manual'." });
    }

    // Count the days left in the month, including today
    // today looks like "2026-10-31"
    const [year, month, day] = today.split('-').map(Number);
    const daysInMonth = new Date(year, month, 0).getDate();
    const daysLeft = daysInMonth - day + 1;

    // The amounts as the user typed them, in cents of their currency
    // NOTE: Cents are used due to how JavaScript inconsistently handles decimal numbers
    // Any further calculation like totalling or currency conversion has to be done in cents so no extra amount is added or lost
    // Example, Math.floor rounds down to the nearest whole number, meaning inconsistent decimals cause extra money to get lost
    // After calculation, it's converted back to 2 places to be stored
    const allowanceCents = Math.round(allowance * 100);
    const inputDailyCents = Math.round(daily_amount * 100);

    // Check the manual daily budget in the user's currency
    if(budget_mode === 'manual' && (isNaN(inputDailyCents) || inputDailyCents <= 0 || inputDailyCents * daysLeft > allowanceCents)){
        return res.status(400).json({ error: "Your daily budget can't add up to more than your monthly allowance." });
    }

    const monthText = String(month).padStart(2, '0');
    const monthStart = `${year}-${monthText}-01`;

    // MYR is the pivot currency: 1 MYR = rate units of the other currency
    const rateResult = await pool.query(`
        SELECT rate FROM exchange_rates
        WHERE currency = $1
    `, [currency]);
    if(rateResult.rows.length === 0){
        return res.status(400).json({ error: `There's no exchange rate for ${currency} yet.` });
    }
    const rate = Number(rateResult.rows[0].rate);

    // Convert to MYR, and work in cents so the daily amounts add up to the allowance exactly
    const allowanceMyrCents = Math.round(allowanceCents / rate);
    let dailyCents;
    let leftoverCents = 0;

    if(budget_mode === 'auto'){
        // Split evenly, rounding down, then hand out the leftover cents
        // one at a time to the first few days
        dailyCents = Math.floor(allowanceMyrCents / daysLeft);
        leftoverCents = allowanceMyrCents - dailyCents * daysLeft;
    }else{
        // Round down so the days can't add up to more than the allowance after converting
        dailyCents = Math.floor(inputDailyCents / rate);
    }

    const client = await pool.connect();
    try{
        await client.query('BEGIN');

        const planResult = await client.query(`
            INSERT INTO monthly_plans (user_id, month, allowance_input_amount, allowance_input_currency,
                allowance_myr, budget_mode, daily_amount)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING *
        `, [userId, monthStart, allowanceCents / 100, currency, allowanceMyrCents / 100, budget_mode, dailyCents / 100]);
        const plan = planResult.rows[0];

        // Build the insert values to insert multiple parts of data in one go
        // e.g. VALUES ($1, $2, $3, $4), ($5, $6, $7, $8), ...
        const values = [];
        const rows = [];
        for(let i = 0; i < daysLeft; i++){
            const date = `${year}-${monthText}-${String(day + i).padStart(2, '0')}`;
            const adjustment = i < leftoverCents ? 0.01 : 0;
            values.push(plan.id, userId, date, adjustment);

            const n = i * 4;
            rows.push(`($${n + 1}, $${n + 2}, $${n + 3}, $${n + 4})`);
        }

        await client.query(`
            INSERT INTO daily_budgets (plan_id, user_id, date, adjustment_total)
            VALUES ${rows.join(', ')}
        `, values);

        await client.query('COMMIT');
        res.status(201).json({ message: "Monthly plan created", result: plan });
    }catch(err){
        await client.query('ROLLBACK');
        throw err;
    }finally{
        client.release();
    }
});

// Get every day of a month, newest first, e.g. /daily-budgets?month=2026-10-01
app.get('/daily-budgets', verifySession, async (req, res) => {
    const { month } = req.query;
    if(!month){
        return res.status(400).json({ error: "Month is missing." });
    }

    // remaining = the daily budget + any adjustments - what was spent
    const result = await pool.query(`
        SELECT d.id, to_char(d.date, 'YYYY-MM-DD') AS date, d.adjustment_total, d.spent_total,
            d.streak_kept, p.daily_amount,
            p.daily_amount + d.adjustment_total - d.spent_total AS remaining
        FROM daily_budgets d
        JOIN monthly_plans p ON d.plan_id = p.id
        WHERE d.user_id = $1 AND p.month = $2
        ORDER BY d.date DESC
    `, [req.user.userId, month]);
    res.json(result.rows);
});

// Get every day of the latest month with a plan before a month, newest first
// e.g. /daily-budgets/older?before=2026-11-01 gives August if September and October were skipped
app.get('/daily-budgets/older', verifySession, async (req, res) => {
    const { before } = req.query;
    if(!before){
        return res.status(400).json({ error: "Month is missing." });
    }

    // An empty list means there are no older plans
    const result = await pool.query(`
        SELECT d.id, to_char(d.date, 'YYYY-MM-DD') AS date, d.adjustment_total, d.spent_total,
            d.streak_kept, p.daily_amount,
            p.daily_amount + d.adjustment_total - d.spent_total AS remaining
        FROM daily_budgets d
        JOIN monthly_plans p ON d.plan_id = p.id
        WHERE d.user_id = $1 AND p.month = (
            SELECT MAX(month) FROM monthly_plans
            WHERE user_id = $1 AND month < $2
        )
        ORDER BY d.date DESC
    `, [req.user.userId, before]);
    res.json(result.rows);
});

// Get the categories for a form, e.g. /categories?type=expense
// Categories marked as 'both' show up in either form
app.get('/categories', verifySession, async (req, res) => {
    const { type } = req.query;
    if(!['expense', 'income'].includes(type)){
        return res.status(400).json({ error: "Type must be either 'expense' or 'income'." });
    }

    const result = await pool.query(`
        SELECT id, name FROM categories
        WHERE type = $1 OR type = 'both'
        ORDER BY id
    `, [type]);
    res.json(result.rows);
});

// Convert an amount to MYR, the pivot currency: 1 MYR = rate units of the other currency
// Gives back null if there's no rate for that currency yet
async function convertToMyr(amount, currency){
    const result = await pool.query(`
        SELECT rate FROM exchange_rates
        WHERE currency = $1
    `, [currency]);
    if(result.rows.length === 0){
        return null;
    }
    return Math.round(amount * 100 / Number(result.rows[0].rate)) / 100;
}

// Count the days left in a month, including today. The date looks like "2026-11-03"
function daysLeftInMonth(date){
    const [year, month, day] = date.split('-').map(Number);
    return new Date(year, month, 0).getDate() - day + 1;
}

// Check the fields used to create and edit an expense
function checkExpenseFields({ name, category_id, amount, currency, deduction_option }){
    if(!name || !category_id || !amount || !currency || !deduction_option){
        return "One or some fields are empty.";
    }
    if(isNaN(amount) || Math.round(amount * 100) <= 0){
        return "Invalid amount.";
    }
    if(!['today', 'spread'].includes(deduction_option)){
        return "Deduction option must be either 'today' or 'spread'.";
    }
    return null;
}

// Find the user's row for today
async function findToday(userId){
    const result = await pool.query(`
        SELECT d.id, d.plan_id, to_char(d.date, 'YYYY-MM-DD') AS date, s.default_overspend
        FROM daily_budgets d
        JOIN user_settings s ON s.user_id = d.user_id
        WHERE d.user_id = $1 AND d.date = (NOW() AT TIME ZONE s.timezone)::date
    `, [userId]);
    return result.rows[0];
}

// Apply an expense to the budget, or take it back off with a direction of -1
async function applyExpense(client, planId, date, amountMyr, deductionOption, direction){
    if(deductionOption === 'today'){
        await client.query(`
            UPDATE daily_budgets
            SET spent_total = spent_total + $1, updated_at = NOW()
            WHERE plan_id = $2 AND date = $3
        `, [amountMyr * direction, planId, date]);
        return;
    }

    await spreadOverDays(client, planId, date, amountMyr, direction);
}

// Add an income to the budget, either on today or split across the rest of the month
async function applyIncome(client, planId, date, amountMyr, distribution){
    if(distribution === 'today'){
        await client.query(`
            UPDATE daily_budgets
            SET adjustment_total = adjustment_total + $1, updated_at = NOW()
            WHERE plan_id = $2 AND date = $3
        `, [amountMyr, planId, date]);
        return;
    }

    await spreadOverDays(client, planId, date, amountMyr, -1);
}

// Spread an amount over this day and the rest of the month
// A direction of 1 takes it off each day's budget, and -1 adds it on
async function spreadOverDays(client, planId, date, amountMyr, direction){
    // Split evenly, rounding down, then hand out the leftover cents
    // one at a time to the first few days
    const daysLeft = daysLeftInMonth(date);
    const amountCents = Math.round(amountMyr * 100);
    const shareCents = Math.floor(amountCents / daysLeft);
    const leftoverCents = amountCents - shareCents * daysLeft;

    // One query updates all of the days
    // Ex: RMXXX adjustment - (1) * (0.11 + (0.01 or 0))
    await client.query(`
        UPDATE daily_budgets
        SET adjustment_total = adjustment_total
                - $1::numeric * ($2::numeric + CASE WHEN date < $3::date + $4::integer THEN 0.01 ELSE 0 END),
            updated_at = NOW()
        WHERE plan_id = $5 AND date >= $3::date
    `, [direction, shareCents / 100, date, leftoverCents, planId]);
}

// Find an expense to edit or delete, and whether its day is still today
async function findExpenseToChange(expenseId, userId){
    const result = await pool.query(`
        SELECT e.amount_myr, e.deduction_option, d.plan_id, to_char(d.date, 'YYYY-MM-DD') AS date,
            d.date = (NOW() AT TIME ZONE s.timezone)::date AS is_today
        FROM expenses e
        JOIN daily_budgets d ON e.day_id = d.id
        JOIN user_settings s ON s.user_id = e.user_id
        WHERE e.id = $1 AND e.user_id = $2 AND e.deleted_at IS NULL
    `, [expenseId, userId]);
    return result.rows[0];
}

// Get a day's expenses, newest first, e.g. /expenses?day_id=12
app.get('/expenses', verifySession, async (req, res) => {
    const { day_id } = req.query;
    if(!day_id){
        return res.status(400).json({ error: "Day is missing." });
    }

    const result = await pool.query(`
        SELECT e.id, e.category_id, c.name AS category_name, e.name, e.description, e.input_amount,
            e.input_currency, e.amount_myr, e.deduction_option, e.created_at
        FROM expenses e
        JOIN categories c ON e.category_id = c.id
        WHERE e.user_id = $1 AND e.day_id = $2 AND e.deleted_at IS NULL
        ORDER BY e.created_at DESC
    `, [req.user.userId, day_id]);
    res.json(result.rows);
});

// Log an expense on today, the day in the user's timezone
app.post('/expenses', verifySession, async (req, res) => {
    const userId = req.user.userId;
    const { name, description, category_id, amount, currency, deduction_option } = req.body;

    const fieldError = checkExpenseFields(req.body);
    if(fieldError){
        return res.status(400).json({ error: fieldError });
    }

    const amountMyr = await convertToMyr(amount, currency);
    if(amountMyr === null){
        return res.status(400).json({ error: `There's no exchange rate for ${currency} yet.` });
    }

    const day = await findToday(userId);
    if(!day){
        return res.status(400).json({ error: "There's no budget set up for today." });
    }

    if(deduction_option === 'spread' && daysLeftInMonth(day.date) === 1){
        return res.status(400).json({ error: "You can't redistribute a cost on the last day of the month." });
    }

    const client = await pool.connect();
    try{
        await client.query('BEGIN');

        const result = await client.query(`
            INSERT INTO expenses (user_id, day_id, category_id, name, description, input_amount,
                input_currency, amount_myr, deduction_option, overspend_option)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            RETURNING *
        `, [userId, day.id, category_id, name, description || null, Math.round(amount * 100) / 100,
            currency, amountMyr, deduction_option, day.default_overspend]);
        await applyExpense(client, day.plan_id, day.date, amountMyr, deduction_option, 1);

        await client.query('COMMIT');
        res.status(201).json({ message: "Expense added", result: result.rows[0] });
    }catch(err){
        await client.query('ROLLBACK');
        throw err;
    }finally{
        client.release();
    }
});

// Edit an expense
// Expenses are locked once their day ends
app.patch('/expenses/:id', verifySession, async (req, res) => {
    const { name, description, category_id, amount, currency, deduction_option } = req.body;

    const fieldError = checkExpenseFields(req.body);
    if(fieldError){
        return res.status(400).json({ error: fieldError });
    }

    const amountMyr = await convertToMyr(amount, currency);
    if(amountMyr === null){
        return res.status(400).json({ error: `There's no exchange rate for ${currency} yet.` });
    }

    const expense = await findExpenseToChange(req.params.id, req.user.userId);
    if(!expense){
        return res.status(404).json({ error: "Expense not found." });
    }
    if(!expense.is_today){
        return res.status(403).json({ error: "Expenses are locked once their day ends." });
    }
    if(deduction_option === 'spread' && daysLeftInMonth(expense.date) === 1){
        return res.status(400).json({ error: "You can't redistribute a cost on the last day of the month." });
    }

    const client = await pool.connect();
    try{
        await client.query('BEGIN');

        // Take the old amount back off the budget, then apply the new one
        await applyExpense(client, expense.plan_id, expense.date, Number(expense.amount_myr), expense.deduction_option, -1);
        await applyExpense(client, expense.plan_id, expense.date, amountMyr, deduction_option, 1);

        const result = await client.query(`
            UPDATE expenses
            SET category_id = $1, name = $2, description = $3, input_amount = $4, input_currency = $5,
                amount_myr = $6, deduction_option = $7, updated_at = NOW()
            WHERE id = $8
            RETURNING *
        `, [category_id, name, description || null, Math.round(amount * 100) / 100, currency,
            amountMyr, deduction_option, req.params.id]);

        await client.query('COMMIT');
        res.json({ message: "Expense updated", result: result.rows[0] });
    }catch(err){
        await client.query('ROLLBACK');
        throw err;
    }finally{
        client.release();
    }
});

// Soft delete an expense
// Expenses are locked once their day ends
app.delete('/expenses/:id', verifySession, async (req, res) => {
    const expense = await findExpenseToChange(req.params.id, req.user.userId);
    if(!expense){
        return res.status(404).json({ error: "Expense not found." });
    }
    if(!expense.is_today){
        return res.status(403).json({ error: "Expenses are locked once their day ends." });
    }

    const client = await pool.connect();
    try{
        await client.query('BEGIN');

        await client.query(`
            UPDATE expenses
            SET deleted_at = NOW(), updated_at = NOW()
            WHERE id = $1
        `, [req.params.id]);
        await applyExpense(client, expense.plan_id, expense.date, Number(expense.amount_myr), expense.deduction_option, -1);

        await client.query('COMMIT');
        res.json({ message: "Expense deleted" });
    }catch(err){
        await client.query('ROLLBACK');
        throw err;
    }finally{
        client.release();
    }
});

// Log an income on today
app.post('/incomes', verifySession, async (req, res) => {
    const userId = req.user.userId;
    const { name, description, category_id, amount, currency, distribution } = req.body;

    if(!name || !category_id || !amount || !currency || !distribution){
        return res.status(400).json({ error: "One or some fields are empty." });
    }
    if(isNaN(amount) || Math.round(amount * 100) <= 0){
        return res.status(400).json({ error: "Invalid amount." });
    }
    if(!['today', 'spread'].includes(distribution)){
        return res.status(400).json({ error: "Distribution must be either 'today' or 'spread'." });
    }

    const amountMyr = await convertToMyr(amount, currency);
    if(amountMyr === null){
        return res.status(400).json({ error: `There's no exchange rate for ${currency} yet.` });
    }

    const day = await findToday(userId);
    if(!day){
        return res.status(400).json({ error: "There's no budget set up for today." });
    }

    if(distribution === 'spread' && daysLeftInMonth(day.date) === 1){
        return res.status(400).json({ error: "You can't distribute income on the last day of the month." });
    }

    const client = await pool.connect();
    try{
        await client.query('BEGIN');

        const result = await client.query(`
            INSERT INTO incomes (user_id, day_id, category_id, name, description, input_amount,
                input_currency, amount_myr, distribution)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            RETURNING *
        `, [userId, day.id, category_id, name, description || null, Math.round(amount * 100) / 100,
            currency, amountMyr, distribution]);
        await applyIncome(client, day.plan_id, day.date, amountMyr, distribution);

        await client.query('COMMIT');
        res.status(201).json({ message: "Income added", result: result.rows[0] });
    }catch(err){
        await client.query('ROLLBACK');
        throw err;
    }finally{
        client.release();
    }
});

// Get the latest rates from Frankfurter
async function refreshRates(){
    // Fetch currency rates from the database where the currency is NOT ringgit
    // and at today's date
    const fetchedToday = await pool.query(`
        SELECT currency FROM exchange_rates
        WHERE currency <> 'MYR' AND fetched_at::date = CURRENT_DATE
        LIMIT 1
    `);
    if(fetchedToday.rows.length > 0){
        return;
    }

    try{
        const currencies = ['SGD', 'USD', 'EUR', 'GBP', 'JPY', 'CNY', 'AUD', 'IDR', 'THB'];

        const response = await fetch(`https://api.frankfurter.dev/v1/latest?base=MYR&symbols=${currencies.join(',')}`);
        const data = await response.json();

        // Build one INSERT with a row of values per currency
        // e.g. VALUES ($1, $2, $3), ($4, $5, $6), ...
        const values = [];
        const rows = [];
        for(let i = 0; i < currencies.length; i++){
            values.push(currencies[i], data.rates[currencies[i]], data.date);

            // Skip three each loop since there are three types of data per currency
            // currency code, rate and date
            const n = i * 3;
            rows.push(`($${n + 1}, $${n + 2}, $${n + 3})`);
        }
        // Ex:
        // rows = ['($1, $2, $3)', '($4, $5, $6)', '($7, $8, $9)', ..., '($25, $26, $27)']

        /* values = ['SGD', 0.3144, '2026-11-13',
                'USD', 0.2410, '2026-11-13',
                'EUR', 0.2071, '2026-11-13',.... */
        await pool.query(`
            INSERT INTO exchange_rates (currency, rate, rate_date)
            VALUES ${rows.join(', ')}
            ON CONFLICT (currency) DO UPDATE
            SET rate = EXCLUDED.rate, rate_date = EXCLUDED.rate_date, fetched_at = NOW()
        `, values);
    }catch(err){
        console.error(err);
    }
}

// Get the exchange rates
// 1 MYR = rate units of each currency
app.get('/exchange-rates', verifySession, async (req, res) => {
    await refreshRates();

    const result = await pool.query(`
        SELECT currency, rate, to_char(rate_date, 'YYYY-MM-DD') AS rate_date
        FROM exchange_rates
    `);
    res.json(result.rows);
});

app.post('/friendships', verifySession, async (req, res) => {
    // Select all friendships
    const { friend_id } = req.body;
    const result = await pool.query(`
        INSERT INTO friendships (user_id, friend_id)
        VALUES ($1, $2)
        RETURNING *
    `, [req.user.userId, friend_id]);
    res.status(201).json({ message: "Friend added successfully", result: result.rows[0] })
});

app.get('/friendships', verifySession, async (req, res) => {
    // Only return the people the logged in user is following
    const result = await pool.query(`
        SELECT * FROM friendships
        WHERE user_id = $1 OR friend_id = $1
    `, [req.user.userId]);
    res.json(result.rows);
});

app.patch('/friendships/:id', verifySession, async (req, res) => {
    const { status } = req.body;

    // Only allow the frontend to accept or decline a request
    if(!['accepted', 'declined'].includes(status)){
        return res.status(400).json({ error: "Status must be either 'accepted' or 'declined'." });
    }

    const result = await pool.query(`
        UPDATE friendships
        SET status = $1
        WHERE id = $2 AND friend_id = $3 AND status = 'pending'
        RETURNING *
    `, [status, req.params.id, req.user.userId]);
    if(result.rows.length === 0){
        return res.status(404).json({ error: "No pending friend request found." });
    }
    res.json({ message: `Friend request ${status}`, result: result.rows[0] });
});

app.delete('/friendships/:id', verifySession, async (req, res) => {
    // Delete from the friendships table
    // Where the friend of a user_id is targeted and deleted
    const result = await pool.query(`
        DELETE FROM friendships
        WHERE (user_id = $1 AND friend_id = $2) OR (user_id = $2 AND friend_id = $1)
        RETURNING *
    `, [req.user.userId, req.params.id]);
    if(result.rows.length === 0){
        return res.status(404).json({ error: "You are not following this user." });
    }
    res.json({ message: "Friend removed successfully", result: result.rows[0] });
});

// Middleware for invalid routes
app.use((req, res) => {
    res.status(404).json({ error: 'Route not found' });
});

app.use((err, req, res, next) => {
    console.error(err);
    if(err.status){
        return res.status(err.status).json({ error: err.message });
    }
    res.status(500).json({ error: "Something went wrong, please check back again later." });
});

// Only start the server when running "node index.js" directly,
// not when the tests require this file
if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    console.log(`Auron API running on port ${PORT}`);
  });
}

module.exports = app;