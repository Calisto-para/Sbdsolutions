/* Read the test database in a fresh process.

   When a test server is running, a second PGlite connection in the test
   process can keep an old page state and overwrite the server's writes. This
   helper opens the directory, runs one query, prints JSON and closes at once. */

const sql = String(process.argv[2] || "");
let params = [];
try {
  params = JSON.parse(process.argv[3] || "[]");
} catch {
  params = [];
}

const { query, closeDb } = await import("../server/db.js");
try {
  const rows = await query(sql, params);
  process.stdout.write(JSON.stringify(rows));
} finally {
  await closeDb();
}
