require("dotenv").config();

const Anthropic = require("@anthropic-ai/sdk");

const client = new Anthropic({
  baseURL: "https://api.teamorouter.com",
  apiKey: process.env.TEAMOROUTER_API_KEY,
});

async function main() {
  try {
    const message = await client.messages.create({
      model: "claude-opus-5-5",
      max_tokens: 1024,
      messages: [
        {
          role: "user",
          content: "Hello",
        },
      ],
    });

    console.log(message.content[0]);
  } catch (error) {
    console.error(error);
  }
}

main();