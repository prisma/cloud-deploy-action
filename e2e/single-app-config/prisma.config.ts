import { definePrismaConfig } from "prisma/config";

export default definePrismaConfig({
  service: { start: "node server.js" },
});
