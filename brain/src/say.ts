import { parseArgs } from "node:util";
import { McpBotRuntime } from "./runtime-client.ts";

const USAGE = `Usage: bun brain/src/say.ts <mcp url> '<chat line>' --bot <username>

Makes the bot of that host say one public chat line: a scripted player talking to the agents, for demos and live
tests. --bot is that bot's name (the bot the host runs). Example: bun brain/src/say.ts http://127.0.0.1:25576/mcp 'Ayla, could you build me a house here?' --bot Ayla`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { bot: { type: "string" }, help: { type: "boolean" } },
});
const [url, message] = positionals;
if (values.help || url === undefined || message === undefined || message.trim() === "" || !values.bot) {
  console.log(USAGE);
  process.exit(values.help ? 0 : 2);
}

const runtime = await McpBotRuntime.connect(url, "mine-ai-say", values.bot);
try {
  const outcome = await runtime.say(message);
  console.log(`${outcome.status}${outcome.error === null ? "" : `: ${outcome.error}`}`);
} finally {
  await runtime.close();
}
