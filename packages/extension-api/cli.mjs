#!/usr/bin/env node
import { main } from "./offline.mjs";
main(process.argv.slice(2)).catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
