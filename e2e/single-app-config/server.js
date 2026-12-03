// A repository with a prisma.config.ts and no Composer module. CI writes
// run.json before the deploy, so the answer shows that the deployed files are
// the ones this run uploaded.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const body = readFileSync(new URL("./run.json", import.meta.url));

createServer((_request, response) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(body);
}).listen(Number(process.env.PORT), "0.0.0.0");
