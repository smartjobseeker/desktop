/**
 * Start a finished sidecar, let it download its Chrome, and open that.
 *
 *   node chrome-smoke.mjs <sidecar> blocked|allowed
 *
 * "blocked": the system must stop Chrome and the sidecar must say so. The
 * command it gives is then run, after which Chrome has to open.
 * "allowed": Chrome has to open as it is.
 *
 * chrome-smoke.sh runs it; the why is there.
 */
import { execFileSync, spawn } from "node:child_process";
import readline from "node:readline";

const [sidecarPath, expected] = process.argv.slice(2);
const sidecar = spawn(sidecarPath, [], { stdio: ["pipe", "pipe", "inherit"] });
const received = [];
let wake = () => {};

function fail(why) {
  console.error(`chrome smoke test: ${why}`);
  sidecar.kill();
  process.exit(1);
}

readline.createInterface({ input: sidecar.stdout }).on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    console.log(line); // what the Chrome code logs
    return;
  }
  if (message.type !== "config") console.log(line);
  received.push(message);
  wake();
});
sidecar.on("exit", (code) => fail(`the sidecar ended with code ${code}`));

/** The next message of one of these types, in the order they came. */
async function next(types, seconds) {
  const timer = setTimeout(() => fail(`no ${types} within ${seconds} seconds`), seconds * 1000);
  for (;;) {
    while (received.length > 0) {
      const message = received.shift();
      if (message.type === "chromeFailed" || message.type === "error") fail(message.message);
      if (types.includes(message.type)) {
        clearTimeout(timer);
        return message;
      }
    }
    await new Promise((resolve) => (wake = resolve));
  }
}

const send = (type) => sidecar.stdin.write(JSON.stringify({ type }) + "\n");

// The first start downloads Chrome before it says either.
const first = await next(["chromeBlocked", "chromeAllowed"], 240);
if (expected === "blocked") {
  if (first.type !== "chromeBlocked") fail("this system was to block Chrome, and did not");
  console.log(`$ ${first.command}`);
  execFileSync("bash", ["-c", first.command], { stdio: "inherit" });
  send("checkChrome");
  const second = await next(["chromeBlocked", "chromeAllowed"], 60);
  if (second.type !== "chromeAllowed") fail("Chrome is still blocked after the command");
} else if (first.type !== "chromeAllowed") {
  fail("Chrome is blocked");
}

send("openChrome");
if (!(await next(["chromeDebug"], 60)).open) fail("Chrome did not open");
send("closeChrome");
if ((await next(["chromeDebug"], 30)).open) fail("Chrome did not close");

console.log(`chrome smoke test: passed (${expected})`);
sidecar.removeAllListeners("exit");
sidecar.stdin.end();
