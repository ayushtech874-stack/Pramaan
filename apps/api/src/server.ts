import { createApp } from "./app.js";
import { loadConfig } from "./config/env.js";
import { createAppPool } from "./db/pool.js";

const config = loadConfig();
const pool = createAppPool(config.databaseUrl);
const app = createApp({ pool, config });

app.listen(config.port, () => {
  console.log(`Pramaan API listening on port ${config.port}`);
});
