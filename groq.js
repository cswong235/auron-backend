const API_URL = "https://api.groq.com/openai/v1/chat/completions";
const MODEL = "openai/gpt-oss-20b";
const API_KEY = process.env.GROQ_API_KEY;

async function askGroq(systemPrompt, question, responseFormat) {
  const response = await fetch(API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: question },
      ],
      response_format: responseFormat,
    }),
  });
  if (!response.ok) {
    if (response.status === 404) {
      throw new Error("That model is not on your account. Try another MODEL.");
    }
    if (response.status === 429) {
      const error = new Error("Too many requests. Wait a minute and try again.");
      error.status = 429;
      throw error;
    }
    throw new Error("Something went wrong. Check your API key in .env.");
  }
  const data = await response.json();
  return data.choices[0].message.content;
}

module.exports = { askGroq };
