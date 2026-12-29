const request = require("supertest");

// Mock Supabase client auth methods to prevent it from creating actual accounts
jest.mock("./supabaseClient", () => ({
  supabase: {
    auth: {
      signUp: jest.fn(),
      signInWithPassword: jest.fn(),
      getUser: jest.fn(),
    },
  },
}));

// Mock database connection and pool
jest.mock("pg", () => {
  const pool = { query: jest.fn(), connect: jest.fn() };
  return { Pool: jest.fn(() => pool) };
});

jest.mock("./groq", () => ({ askGroq: jest.fn() }));

const app = require("./index");
const { supabase } = require("./supabaseClient");
const { askGroq } = require("./groq");
const { Pool } = require("pg");
const pool = new Pool();
const client = { query: jest.fn(), release: jest.fn() };

// Dummy data
const USER_ID = "11111111-1111-1111-1111-111111111111";
const EMAIL = "tester@example.com";
const PASSWORD = "password123";
const SESSION = { access_token: "fake-access-token", refresh_token: "fake-refresh-token" };
const AUTH = { Authorization: "Bearer fake-access-token" };

// Today is 3 November 2026, so there are 28 days left in the month counting today
const TODAY = "2026-11-03";
const PLAN_ID = 3;
const TODAY_ROW = { id: 7, plan_id: PLAN_ID, date: TODAY, default_overspend: "next_day" };

// What Frankfurter sends back: how much of each currency 1 MYR buys
const FRANKFURTER = {
  date: "2026-11-06",
  rates: { SGD: 0.31444, USD: 0.24606, EUR: 0.21839, GBP: 0.18227, JPY: 38.939, CNY: 1.6418, AUD: 0.35076, IDR: 4460.9, THB: 8.2775 },
};

beforeEach(() => {
  // Reset all mocks, including any queued database results a test didn't use up
  jest.resetAllMocks();
  pool.connect.mockResolvedValue(client);
  client.query.mockResolvedValue({ rows: [] });
  // Nearly all routes call verifySession so mock the session as well
  supabase.auth.getUser.mockResolvedValue({
    data: { user: { id: USER_ID, email: EMAIL } },
    error: null,
  });
});

// Login and registration

test("POST /signup creates an account and returns a session", async () => {
  supabase.auth.signUp.mockResolvedValue({
    data: { user: { id: USER_ID, email: EMAIL }, session: SESSION },
    error: null,
  });

  const res = await request(app).post("/signup").send({ email: EMAIL, password: PASSWORD });
  console.log("1. POST /signup creates an account and returns a session:", res.statusCode, res.body);

  expect(res.statusCode).toBe(201);
  expect(res.body.session.access_token).toBe("fake-access-token");
});

test("POST /signup refuses an email that's already in use", async () => {
  supabase.auth.signUp.mockResolvedValue({
    data: { user: null, session: null },
    error: { message: "User already registered" },
  });

  const res = await request(app).post("/signup").send({ email: EMAIL, password: PASSWORD });
  console.log("2. POST /signup refuses an email that's already in use:", res.statusCode, res.body);

  expect(res.statusCode).toBe(409);
  expect(res.body.error).toBe("Email already in use.");
});

test("POST /login returns a session", async () => {
  supabase.auth.signInWithPassword.mockResolvedValue({
    data: { session: SESSION },
    error: null,
  });

  const res = await request(app).post("/login").send({ email: EMAIL, password: PASSWORD });
  console.log("3. POST /login returns a session:", res.statusCode, res.body);

  expect(res.statusCode).toBe(200);
  expect(res.body.session.access_token).toBe("fake-access-token");
});

test("POST /login refuses a wrong password", async () => {
  supabase.auth.signInWithPassword.mockResolvedValue({
    data: { session: null },
    error: { message: "Invalid login credentials" },
  });

  const res = await request(app).post("/login").send({ email: EMAIL, password: "wrong" });
  console.log("4. POST /login refuses a wrong password:", res.statusCode, res.body);

  expect(res.statusCode).toBe(401);
  expect(res.body.error).toBe("Invalid login credentials");
});

// Setup

test("POST /monthly-plans splits the allowance so the days add up to it exactly", async () => {
  pool.query.mockResolvedValueOnce({ rows: [{ rate: "1" }] });
  client.query
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [{ id: PLAN_ID }] });

  const res = await request(app)
    .post("/monthly-plans")
    .set(AUTH)
    .send({ allowance: 100, currency: "MYR", budget_mode: "auto", today: TODAY });
  console.log("5. POST /monthly-plans splits the allowance so the days add up to it exactly:", res.statusCode, res.body);

  expect(res.statusCode).toBe(201);

  const plan = client.query.mock.calls[1][1];
  const days = client.query.mock.calls[2][1];
  expect(plan[6]).toBe(3.57);
  expect(days).toHaveLength(28 * 4);
  expect(days[2]).toBe(TODAY);
  expect(days[days.length - 2]).toBe("2026-11-30");

  let totalCents = 0;
  for (let i = 3; i < days.length; i += 4) {
    totalCents += Math.round(plan[6] * 100) + Math.round(days[i] * 100);
  }
  expect(totalCents).toBe(10000);
  expect(client.query).toHaveBeenLastCalledWith("COMMIT");
});

test("POST /monthly-plans in another currency adds up to the allowance in MYR exactly", async () => {
  pool.query.mockResolvedValueOnce({ rows: [{ rate: "0.31444" }] });
  client.query
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [{ id: PLAN_ID }] });

  const res = await request(app)
    .post("/monthly-plans")
    .set(AUTH)
    .send({ allowance: 500, currency: "SGD", budget_mode: "auto", today: TODAY });
  console.log("6. POST /monthly-plans in another currency adds up to the allowance in MYR exactly:", res.statusCode, res.body);

  expect(res.statusCode).toBe(201);

  const plan = client.query.mock.calls[1][1];
  const days = client.query.mock.calls[2][1];
  expect(plan[2]).toBe(500);
  expect(plan[3]).toBe("SGD");
  expect(plan[4]).toBe(1590.13);

  let totalCents = 0;
  for (let i = 3; i < days.length; i += 4) {
    totalCents += Math.round(plan[6] * 100) + Math.round(days[i] * 100);
  }
  expect(totalCents).toBe(159013);
});

// Day display

test("GET /daily-budgets returns the month's days with what's left of each", async () => {
  pool.query.mockResolvedValueOnce({
    rows: [
      { id: 7, date: TODAY, remaining: "30.00" },
      { id: 6, date: "2026-11-02", remaining: "-5.00" },
    ],
  });

  const res = await request(app).get("/daily-budgets?month=2026-11-01").set(AUTH);
  console.log("7. GET /daily-budgets returns the month's days with what's left of each:", res.statusCode, res.body);

  expect(res.statusCode).toBe(200);
  expect(res.body).toHaveLength(2);
  expect(pool.query.mock.calls[0][0]).toContain("p.daily_amount + d.adjustment_total - d.spent_total AS remaining");
  expect(pool.query.mock.calls[0][1]).toEqual([USER_ID, "2026-11-01"]);
});

test("GET /daily-budgets refuses a request with no month", async () => {
  const res = await request(app).get("/daily-budgets").set(AUTH);
  console.log("8. GET /daily-budgets refuses a request with no month:", res.statusCode, res.body);

  expect(res.statusCode).toBe(400);
  expect(pool.query).not.toHaveBeenCalled();
});

test("GET /daily-budgets/older skips months the user didn't set up", async () => {
  pool.query.mockResolvedValueOnce({ rows: [{ id: 1, date: "2026-08-31", remaining: "10.00" }] });

  const res = await request(app).get("/daily-budgets/older?before=2026-11-01").set(AUTH);
  console.log("9. GET /daily-budgets/older skips months the user didn't set up:", res.statusCode, res.body);

  expect(res.statusCode).toBe(200);
  expect(res.body[0].date).toBe("2026-08-31");
  // It looks for the newest month with a plan, instead of just the month before
  expect(pool.query.mock.calls[0][0]).toContain("SELECT MAX(month) FROM monthly_plans");
});

// Expense logging

test("GET /expenses returns a day's expenses, leaving out deleted ones", async () => {
  pool.query.mockResolvedValueOnce({ rows: [{ id: 1, name: "Noodles", category_name: "Food", amount_myr: "10.00" }] });

  const res = await request(app).get("/expenses?day_id=7").set(AUTH);
  console.log("10. GET /expenses returns a day's expenses, leaving out deleted ones:", res.statusCode, res.body);

  expect(res.statusCode).toBe(200);
  expect(res.body[0].name).toBe("Noodles");
  expect(pool.query.mock.calls[0][0]).toContain("e.deleted_at IS NULL");
});

test("POST /expenses takes the amount off today's budget", async () => {
  pool.query
    .mockResolvedValueOnce({ rows: [{ rate: "1" }] }) // the MYR exchange rate
    .mockResolvedValueOnce({ rows: [TODAY_ROW] }); // today's row
  client.query
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [{ id: 1, name: "Noodles" }] }); // the saved expense

  const res = await request(app)
    .post("/expenses")
    .set(AUTH)
    .send({ name: "Noodles", category_id: 1, amount: 10, currency: "MYR", deduction_option: "today" });
  console.log("11. POST /expenses takes the amount off today's budget:", res.statusCode, res.body);

  expect(res.statusCode).toBe(201);
  expect(client.query.mock.calls[2][0]).toContain("spent_total = spent_total + $1");
  expect(client.query.mock.calls[2][1]).toEqual([10, PLAN_ID, TODAY]);
  expect(client.query).toHaveBeenLastCalledWith("COMMIT");
});

test("POST /expenses can redistribute the cost over the rest of the month", async () => {
  pool.query
    .mockResolvedValueOnce({ rows: [{ rate: "1" }] })
    .mockResolvedValueOnce({ rows: [TODAY_ROW] });
  client.query
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [{ id: 1, name: "Laptop stand" }] });

  const res = await request(app)
    .post("/expenses")
    .set(AUTH)
    .send({ name: "Laptop stand", category_id: 4, amount: 100, currency: "MYR", deduction_option: "spread" });
  console.log("12. POST /expenses can redistribute the cost over the rest of the month:", res.statusCode, res.body);

  expect(res.statusCode).toBe(201);
  // RM100 over 28 days is RM3.57 each, with the 4 leftover cents going to the first 4 days
  expect(client.query.mock.calls[2][1]).toEqual([1, 3.57, TODAY, 4, PLAN_ID]);
});

test("POST /expenses refuses an expense with empty fields", async () => {
  const res = await request(app).post("/expenses").set(AUTH).send({ name: "", amount: 10 });
  console.log("13. POST /expenses refuses an expense with empty fields:", res.statusCode, res.body);

  expect(res.statusCode).toBe(400);
  expect(pool.query).not.toHaveBeenCalled();
});

test("PATCH /expenses/:id takes the old amount back off and applies the new one", async () => {
  pool.query
    .mockResolvedValueOnce({ rows: [{ rate: "1" }] })
    .mockResolvedValueOnce({
      rows: [{ amount_myr: "10.00", deduction_option: "today", plan_id: PLAN_ID, date: TODAY, is_today: true }],
    }); // the expense as it was
  client.query
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [] }) // undo the old amount
    .mockResolvedValueOnce({ rows: [] }) // apply the new amount
    .mockResolvedValueOnce({ rows: [{ id: 1, name: "Noodles", input_amount: "15.00" }] }); // the updated expense

  const res = await request(app)
    .patch("/expenses/1")
    .set(AUTH)
    .send({ name: "Noodles", category_id: 1, amount: 15, currency: "MYR", deduction_option: "today" });
  console.log("14. PATCH /expenses/:id takes the old amount back off and applies the new one:", res.statusCode, res.body);

  expect(res.statusCode).toBe(200);
  expect(client.query.mock.calls[1][1]).toEqual([-10, PLAN_ID, TODAY]);
  expect(client.query.mock.calls[2][1]).toEqual([15, PLAN_ID, TODAY]);
  expect(client.query).toHaveBeenLastCalledWith("COMMIT");
});

test("PATCH /expenses/:id refuses a deduction option that isn't today or spread", async () => {
  const res = await request(app)
    .patch("/expenses/1")
    .set(AUTH)
    .send({ name: "Noodles", category_id: 1, amount: 15, currency: "MYR", deduction_option: "weekly" });
  console.log("15. PATCH /expenses/:id refuses a deduction option that isn't today or spread:", res.statusCode, res.body);

  expect(res.statusCode).toBe(400);
  expect(res.body.error).toBe("Deduction option must be either 'today' or 'spread'.");
  expect(pool.query).not.toHaveBeenCalled();
  expect(pool.connect).not.toHaveBeenCalled();
});

test("PATCH /expenses/:id undoes everything if saving the expense fails", async () => {
  pool.query
    .mockResolvedValueOnce({ rows: [{ rate: "1" }] })
    .mockResolvedValueOnce({
      rows: [{ amount_myr: "10.00", deduction_option: "today", plan_id: PLAN_ID, date: TODAY, is_today: true }],
    });
  client.query
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [] })
    .mockRejectedValueOnce(new Error("Database error"));

  const res = await request(app)
    .patch("/expenses/1")
    .set(AUTH)
    .send({ name: "Noodles", category_id: 1, amount: 15, currency: "MYR", deduction_option: "today" });
  console.log("16. PATCH /expenses/:id undoes everything if saving the expense fails:", res.statusCode, res.body);

  expect(res.statusCode).toBe(500);
  expect(client.query).toHaveBeenLastCalledWith("ROLLBACK");
  expect(client.query).not.toHaveBeenCalledWith("COMMIT");
  expect(client.release).toHaveBeenCalled();
});

test("DELETE /expenses/:id marks the expense as deleted and gives the money back", async () => {
  pool.query.mockResolvedValueOnce({
    rows: [{ amount_myr: "10.00", deduction_option: "today", plan_id: PLAN_ID, date: TODAY, is_today: true }],
  });

  const res = await request(app).delete("/expenses/1").set(AUTH);
  console.log("17. DELETE /expenses/:id marks the expense as deleted and gives the money back:", res.statusCode, res.body);

  expect(res.statusCode).toBe(200);
  // A soft delete: the row stays and only gets marked
  expect(client.query.mock.calls[1][0]).toContain("SET deleted_at = NOW()");
  expect(client.query.mock.calls[2][1]).toEqual([-10, PLAN_ID, TODAY]);
  expect(client.query).toHaveBeenLastCalledWith("COMMIT");
});

test("DELETE /expenses/:id refuses an expense from a day that's over", async () => {
  pool.query.mockResolvedValueOnce({
    rows: [{ amount_myr: "10.00", deduction_option: "today", plan_id: PLAN_ID, date: "2026-11-02", is_today: false }],
  });

  const res = await request(app).delete("/expenses/1").set(AUTH);
  console.log("18. DELETE /expenses/:id refuses an expense from a day that's over:", res.statusCode, res.body);

  expect(res.statusCode).toBe(403);
  expect(pool.query).toHaveBeenCalledTimes(1);
  expect(pool.connect).not.toHaveBeenCalled();
});

// Income logging

test("POST /incomes adds the amount to today's budget", async () => {
  pool.query
    .mockResolvedValueOnce({ rows: [{ rate: "1" }] })
    .mockResolvedValueOnce({ rows: [TODAY_ROW] });
  client.query
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [{ id: 1, name: "Freelance" }] });

  const res = await request(app)
    .post("/incomes")
    .set(AUTH)
    .send({ name: "Freelance", category_id: 9, amount: 100, currency: "MYR", distribution: "today" });
  console.log("19. POST /incomes adds the amount to today's budget:", res.statusCode, res.body);

  expect(res.statusCode).toBe(201);
  expect(client.query.mock.calls[1][0]).toContain("INSERT INTO incomes");
  expect(client.query.mock.calls[2][0]).toContain("adjustment_total = adjustment_total + $1");
  expect(client.query.mock.calls[2][1]).toEqual([100, PLAN_ID, TODAY]);
  expect(client.query).toHaveBeenLastCalledWith("COMMIT");
});

test("POST /incomes can distribute the amount over the rest of the month", async () => {
  pool.query
    .mockResolvedValueOnce({ rows: [{ rate: "1" }] })
    .mockResolvedValueOnce({ rows: [TODAY_ROW] });
  client.query
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [{ id: 1, name: "Freelance" }] });

  const res = await request(app)
    .post("/incomes")
    .set(AUTH)
    .send({ name: "Freelance", category_id: 9, amount: 100, currency: "MYR", distribution: "spread" });
  console.log("20. POST /incomes can distribute the amount over the rest of the month:", res.statusCode, res.body);

  expect(res.statusCode).toBe(201);
  // A direction of -1 adds each day's share on instead of taking it off
  expect(client.query.mock.calls[2][1]).toEqual([-1, 3.57, TODAY, 4, PLAN_ID]);
});

test("POST /incomes refuses to distribute on the last day of the month", async () => {
  pool.query
    .mockResolvedValueOnce({ rows: [{ rate: "1" }] })
    .mockResolvedValueOnce({ rows: [{ id: 30, plan_id: PLAN_ID, date: "2026-11-30", default_overspend: "next_day" }] });

  const res = await request(app)
    .post("/incomes")
    .set(AUTH)
    .send({ name: "Freelance", category_id: 9, amount: 100, currency: "MYR", distribution: "spread" });
  console.log("21. POST /incomes refuses to distribute on the last day of the month:", res.statusCode, res.body);

  expect(res.statusCode).toBe(400);
  expect(pool.query).toHaveBeenCalledTimes(2);
  expect(pool.connect).not.toHaveBeenCalled();
});

test("POST /incomes refuses an income with empty fields", async () => {
  const res = await request(app).post("/incomes").set(AUTH).send({ name: "Freelance" });
  console.log("22. POST /incomes refuses an income with empty fields:", res.statusCode, res.body);

  expect(res.statusCode).toBe(400);
  expect(pool.query).not.toHaveBeenCalled();
});

test("POST /incomes refuses a distribution that isn't today or spread", async () => {
  const res = await request(app)
    .post("/incomes")
    .set(AUTH)
    .send({ name: "Freelance", category_id: 9, amount: 100, currency: "MYR", distribution: "wishlist" });
  console.log("23. POST /incomes refuses a distribution that isn't today or spread:", res.statusCode, res.body);

  expect(res.statusCode).toBe(400);
  expect(res.body.error).toBe("Distribution must be either 'today' or 'spread'.");
  expect(pool.query).not.toHaveBeenCalled();
});

// Currency conversion

test("POST /expenses in another currency keeps the original amount and saves it in MYR", async () => {
  pool.query
    .mockResolvedValueOnce({ rows: [{ rate: "0.31444" }] }) // 1 MYR buys S$0.31444
    .mockResolvedValueOnce({ rows: [TODAY_ROW] });
  client.query
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [{ id: 1, name: "Kaya toast" }] });

  const res = await request(app)
    .post("/expenses")
    .set(AUTH)
    .send({ name: "Kaya toast", category_id: 1, amount: 10, currency: "SGD", deduction_option: "today" });
  console.log("24. POST /expenses in another currency keeps the original amount and saves it in MYR:", res.statusCode, res.body);

  expect(res.statusCode).toBe(201);
  // S$10 / 0.31444 = RM31.80, while the original S$10 is kept too
  const saved = client.query.mock.calls[1][1];
  expect(saved[5]).toBe(10);
  expect(saved[6]).toBe("SGD");
  expect(saved[7]).toBe(31.8);
  expect(client.query.mock.calls[2][1]).toEqual([31.8, PLAN_ID, TODAY]);
});

test("POST /expenses refuses a currency that has no rate yet", async () => {
  pool.query.mockResolvedValueOnce({ rows: [] });

  const res = await request(app)
    .post("/expenses")
    .set(AUTH)
    .send({ name: "Pad thai", category_id: 1, amount: 50, currency: "THB", deduction_option: "today" });
  console.log("25. POST /expenses refuses a currency that has no rate yet:", res.statusCode, res.body);

  expect(res.statusCode).toBe(400);
  expect(res.body.error).toBe("There's no exchange rate for THB yet.");
});

test("GET /exchange-rates fetches the latest rates from Frankfurter the first time each day", async () => {
  global.fetch = jest.fn().mockResolvedValue({ json: async () => FRANKFURTER });
  pool.query
    .mockResolvedValueOnce({ rows: [] }) // nothing has been fetched yet today
    .mockResolvedValueOnce({ rows: [] }) // save the new rates
    .mockResolvedValueOnce({ rows: [{ currency: "SGD", rate: "0.31444000", rate_date: "2026-11-06" }] });

  const res = await request(app).get("/exchange-rates").set(AUTH);
  console.log("26. GET /exchange-rates fetches the latest rates from Frankfurter the first time each day:", res.statusCode, res.body);

  expect(res.statusCode).toBe(200);
  expect(global.fetch).toHaveBeenCalledTimes(1);
  expect(global.fetch.mock.calls[0][0]).toContain("base=MYR");
  // All 9 currencies are saved in one query, with 3 values each
  expect(pool.query.mock.calls[1][0]).toContain("ON CONFLICT (currency) DO UPDATE");
  expect(pool.query.mock.calls[1][1]).toHaveLength(27);
  expect(pool.query.mock.calls[1][1].slice(0, 3)).toEqual(["SGD", 0.31444, "2026-11-06"]);
});

test("GET /exchange-rates doesn't fetch again later in the same day", async () => {
  global.fetch = jest.fn();
  pool.query
    .mockResolvedValueOnce({ rows: [{ currency: "USD" }] }) // already fetched today
    .mockResolvedValueOnce({ rows: [{ currency: "SGD", rate: "0.31444000", rate_date: "2026-11-06" }] });

  const res = await request(app).get("/exchange-rates").set(AUTH);
  console.log("27. GET /exchange-rates doesn't fetch again later in the same day:", res.statusCode, res.body);

  expect(res.statusCode).toBe(200);
  expect(global.fetch).not.toHaveBeenCalled();
  expect(res.body[0].currency).toBe("SGD");
});

test("GET /exchange-rates still sends the old rates when Frankfurter can't be reached", async () => {
  global.fetch = jest.fn().mockRejectedValue(new Error("Network down"));
  pool.query
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [{ currency: "SGD", rate: "0.31000000", rate_date: "2026-11-05" }] });

  const res = await request(app).get("/exchange-rates").set(AUTH);
  console.log("28. GET /exchange-rates still sends the old rates when Frankfurter can't be reached:", res.statusCode, res.body);

  expect(res.statusCode).toBe(200);
  expect(res.body[0].rate).toBe("0.31000000");
});

// Settings

test("GET /settings sends the rate of the user's currency", async () => {
  pool.query.mockResolvedValueOnce({ rows: [{ user_id: USER_ID, default_currency: "USD", rate: "0.24606" }] });

  const res = await request(app).get("/settings").set(AUTH);
  console.log("38. GET /settings sends the rate of the user's currency:", res.statusCode, res.body);

  expect(res.statusCode).toBe(200);
  expect(res.body.default_currency).toBe("USD");
  expect(res.body.rate).toBe("0.24606");
  expect(pool.query.mock.calls[0][0]).toContain("LEFT JOIN exchange_rates");
});

test("PATCH /settings saves a supported currency", async () => {
  pool.query.mockResolvedValueOnce({ rows: [{ user_id: USER_ID, default_currency: "SGD" }] });

  const res = await request(app).patch("/settings").set(AUTH).send({ default_currency: "SGD" });
  console.log("39. PATCH /settings saves a supported currency:", res.statusCode, res.body);

  expect(res.statusCode).toBe(200);
  expect(pool.query.mock.calls[0][1]).toEqual(["SGD", USER_ID]);
});

test("PATCH /settings refuses a currency Auron doesn't support", async () => {
  const res = await request(app).patch("/settings").set(AUTH).send({ default_currency: "ABC" });
  console.log("40. PATCH /settings refuses a currency Auron doesn't support:", res.statusCode, res.body);

  expect(res.statusCode).toBe(400);
  expect(res.body.error).toBe("Invalid currency.");
  expect(pool.query).not.toHaveBeenCalled();
});

test("POST /reset clears the plans and insights and resets the streaks", async () => {
  const res = await request(app).post("/reset").set(AUTH);
  console.log("41. POST /reset clears the plans and insights and resets the streaks:", res.statusCode, res.body);

  expect(res.statusCode).toBe(200);
  expect(client.query.mock.calls[0][0]).toBe("BEGIN");
  expect(client.query.mock.calls[1][0]).toContain("DELETE FROM monthly_plans");
  expect(client.query.mock.calls[2][0]).toContain("DELETE FROM ai_insights");
  expect(client.query.mock.calls[3][0]).toContain("current_streak = 0, highest_streak = 0");
  expect(client.query.mock.calls[1][1]).toEqual([USER_ID]);
  expect(client.query).toHaveBeenLastCalledWith("COMMIT");
  expect(client.release).toHaveBeenCalled();
});

test("POST /reset undoes everything if a step fails", async () => {
  client.query
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [] })
    .mockRejectedValueOnce(new Error("Database error"));

  const res = await request(app).post("/reset").set(AUTH);
  console.log("42. POST /reset undoes everything if a step fails:", res.statusCode, res.body);

  expect(res.statusCode).toBe(500);
  expect(client.query).toHaveBeenLastCalledWith("ROLLBACK");
  expect(client.query).not.toHaveBeenCalledWith("COMMIT");
  expect(client.release).toHaveBeenCalled();
});

// AI insights

const INSIGHT_CONTENT = {
  good_progress: ["You stayed under budget on 5 of 7 days."],
  criticism: ["Food took up most of your spending."],
  what_to_improve: ["Cook at home twice this week."],
};
const WEEK = { period: "week", start: "2026-11-01", end: "2026-11-07" };

test("GET /ai-consent returns null when the user hasn't agreed yet", async () => {
  pool.query.mockResolvedValueOnce({ rows: [{ ai_consent_at: null }] });

  const res = await request(app).get("/ai-consent").set(AUTH);
  console.log("29. GET /ai-consent returns null when the user hasn't agreed yet:", res.statusCode, res.body);

  expect(res.statusCode).toBe(200);
  expect(res.body.ai_consent_at).toBe(null);
  expect(pool.query.mock.calls[0][1]).toEqual([USER_ID]);
});

test("POST /ai-consent saves the time the user agreed", async () => {
  pool.query.mockResolvedValueOnce({ rows: [{ ai_consent_at: "2026-11-03T10:00:00.000Z" }] });

  const res = await request(app).post("/ai-consent").set(AUTH);
  console.log("30. POST /ai-consent saves the time the user agreed:", res.statusCode, res.body);

  expect(res.statusCode).toBe(200);
  expect(res.body.ai_consent_at).toBe("2026-11-03T10:00:00.000Z");
  expect(pool.query.mock.calls[0][0]).toContain("SET ai_consent_at = NOW()");
  expect(pool.query.mock.calls[0][1]).toEqual([USER_ID]);
});

test("GET /ai-insights returns the saved insights between two dates", async () => {
  pool.query.mockResolvedValueOnce({
    rows: [{ id: 1, period: "week", period_start: "2026-11-01", content: INSIGHT_CONTENT }],
  });

  const res = await request(app).get("/ai-insights?period=week&from=2026-10-11&to=2026-11-01").set(AUTH);
  console.log("31. GET /ai-insights returns the saved insights between two dates:", res.statusCode, res.body);

  expect(res.statusCode).toBe(200);
  expect(res.body[0].content.criticism).toEqual(INSIGHT_CONTENT.criticism);
  expect(pool.query.mock.calls[0][0]).toContain("period_start BETWEEN $3 AND $4");
  expect(pool.query.mock.calls[0][1]).toEqual([USER_ID, "week", "2026-10-11", "2026-11-01"]);
});

test("GET /ai-insights refuses a period that isn't week or month", async () => {
  const res = await request(app).get("/ai-insights?period=year&from=2026-01-01&to=2026-11-01").set(AUTH);
  console.log("32. GET /ai-insights refuses a period that isn't week or month:", res.statusCode, res.body);

  expect(res.statusCode).toBe(400);
  expect(res.body.error).toBe("Period must be either 'week' or 'month'.");
  expect(pool.query).not.toHaveBeenCalled();
});

test("POST /ai-insights asks Groq and saves its insight for the period", async () => {
  pool.query
    .mockResolvedValueOnce({ rows: [{ ai_consent_at: "2026-11-03T10:00:00.000Z", default_currency: "MYR", rate: "1" }] })
    .mockResolvedValueOnce({ rows: [{ date: "2026-11-01", budget: "30.00", spent_total: "12.50", remaining: "17.50" }] })
    .mockResolvedValueOnce({ rows: [{ date: "2026-11-01", category: "Food", name: "Nasi lemak", amount_myr: "12.50" }] })
    .mockResolvedValueOnce({ rows: [{ id: 1, period: "week", period_start: "2026-11-01", content: INSIGHT_CONTENT }] });
  askGroq.mockResolvedValueOnce(JSON.stringify(INSIGHT_CONTENT));

  const res = await request(app).post("/ai-insights").set(AUTH).send(WEEK);
  console.log("33. POST /ai-insights asks Groq and saves its insight for the period:", res.statusCode, res.body);

  expect(res.statusCode).toBe(201);
  expect(res.body.content.good_progress).toEqual(INSIGHT_CONTENT.good_progress);

  const question = askGroq.mock.calls[0][1];
  const responseFormat = askGroq.mock.calls[0][2];
  expect(question).toContain("2026-11-01: budget 30.00, spent 12.50, remaining 17.50");
  expect(question).toContain("2026-11-01, Food, Nasi lemak, 12.50");
  expect(responseFormat.json_schema.strict).toBe(true);

  expect(pool.query.mock.calls[3][0]).toContain("ON CONFLICT (user_id, period, period_start)");
  expect(pool.query.mock.calls[3][1]).toEqual([USER_ID, "week", "2026-11-01", INSIGHT_CONTENT]);
});

test("POST /ai-insights refuses a user who hasn't agreed to AI insights", async () => {
  pool.query.mockResolvedValueOnce({ rows: [{ ai_consent_at: null }] });

  const res = await request(app).post("/ai-insights").set(AUTH).send(WEEK);
  console.log("34. POST /ai-insights refuses a user who hasn't agreed to AI insights:", res.statusCode, res.body);

  expect(res.statusCode).toBe(403);
  expect(res.body.error).toBe("Please allow AI insights first.");
  expect(askGroq).not.toHaveBeenCalled();
});

test("POST /ai-insights refuses a period with no budget data", async () => {
  pool.query
    .mockResolvedValueOnce({ rows: [{ ai_consent_at: "2026-11-03T10:00:00.000Z" }] })
    .mockResolvedValueOnce({ rows: [] });

  const res = await request(app).post("/ai-insights").set(AUTH).send(WEEK);
  console.log("35. POST /ai-insights refuses a period with no budget data:", res.statusCode, res.body);

  expect(res.statusCode).toBe(400);
  expect(res.body.error).toBe("There's no budget data for this period yet.");
  expect(askGroq).not.toHaveBeenCalled();
});

test("POST /ai-insights passes on Groq's message when there are too many requests", async () => {
  pool.query
    .mockResolvedValueOnce({ rows: [{ ai_consent_at: "2026-11-03T10:00:00.000Z" }] })
    .mockResolvedValueOnce({ rows: [{ date: "2026-11-01", budget: "30.00", spent_total: "0.00", remaining: "30.00" }] })
    .mockResolvedValueOnce({ rows: [] });
  const tooMany = new Error("Too many requests. Wait a minute and try again.");
  tooMany.status = 429;
  askGroq.mockRejectedValueOnce(tooMany);

  const res = await request(app).post("/ai-insights").set(AUTH).send(WEEK);
  console.log("36. POST /ai-insights passes on Groq's message when there are too many requests:", res.statusCode, res.body);

  expect(res.statusCode).toBe(429);
  expect(res.body.error).toBe("Too many requests. Wait a minute and try again.");
  expect(pool.query).toHaveBeenCalledTimes(3);
});

test("POST /ai-insights doesn't save a reply that isn't in the expected shape", async () => {
  pool.query
    .mockResolvedValueOnce({ rows: [{ ai_consent_at: "2026-11-03T10:00:00.000Z" }] })
    .mockResolvedValueOnce({ rows: [{ date: "2026-11-01", budget: "30.00", spent_total: "0.00", remaining: "30.00" }] })
    .mockResolvedValueOnce({ rows: [] });
  askGroq.mockResolvedValueOnce(JSON.stringify({ good_progress: "One long paragraph instead of a list" }));

  const res = await request(app).post("/ai-insights").set(AUTH).send(WEEK);
  console.log("37. POST /ai-insights doesn't save a reply that isn't in the expected shape:", res.statusCode, res.body);

  expect(res.statusCode).toBe(500);
  expect(pool.query).toHaveBeenCalledTimes(3);
});

test("POST /ai-insights sends Groq the amounts in the user's currency", async () => {
  // 1 MYR = 0.25 USD
  pool.query
    .mockResolvedValueOnce({ rows: [{ ai_consent_at: "2026-11-03T10:00:00.000Z", default_currency: "USD", rate: "0.25" }] })
    .mockResolvedValueOnce({ rows: [{ date: "2026-11-01", budget: "40.00", spent_total: "20.00", remaining: "20.00" }] })
    .mockResolvedValueOnce({
      rows: [
        { date: "2026-11-01", category: "Food", name: "Burger", input_amount: "3.00", input_currency: "USD", amount_myr: "12.05" },
        { date: "2026-11-01", category: "Transportation", name: "Bus", input_amount: "8.00", input_currency: "MYR", amount_myr: "8.00" },
      ],
    })
    .mockResolvedValueOnce({ rows: [{ id: 1, period: "week", period_start: "2026-11-01", content: INSIGHT_CONTENT }] });
  askGroq.mockResolvedValueOnce(JSON.stringify(INSIGHT_CONTENT));

  const res = await request(app).post("/ai-insights").set(AUTH).send(WEEK);
  console.log("43. POST /ai-insights sends Groq the amounts in the user's currency:", res.statusCode, res.body);

  expect(res.statusCode).toBe(201);

  const systemPrompt = askGroq.mock.calls[0][0];
  const question = askGroq.mock.calls[0][1];
  expect(systemPrompt).toContain("All amounts are in USD.");
  // RM40, RM20 and RM20 become $10, $5 and $5
  expect(question).toContain("2026-11-01: budget 10.00, spent 5.00, remaining 5.00");
  // Typed in USD, so the typed $3.00 is sent instead of converting RM12.05
  expect(question).toContain("2026-11-01, Food, Burger, 3.00");
  // Typed in MYR, so RM8.00 is converted to $2.00
  expect(question).toContain("2026-11-01, Transportation, Bus, 2.00");
});
