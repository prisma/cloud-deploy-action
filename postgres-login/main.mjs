import { appendFileSync } from "node:fs";
import { login } from "./login.mjs";

try {
  const { password, databaseUrl } = await login(process.env);
  console.log(`::add-mask::${password}`);
  appendFileSync(process.env.GITHUB_ENV, `DATABASE_URL=${databaseUrl}\n`);
  console.log("Logged in to Prisma Postgres. The next steps can use DATABASE_URL.");
} catch (error) {
  console.log(`::error title=Prisma Postgres login failed::${error.message}`);
  process.exitCode = 1;
}
