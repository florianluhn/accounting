/**
 * Apply startup migrations and exit. The server runs the same migrator on boot.
 * Importing the connection takes the database lock and refuses to start when a
 * live process already holds it, so this script cannot overwrite a running server.
 * scripts/update.sh stops the backend and waits for the lock before calling this.
 */
import { saveDatabase } from '../src/server/db/connection.js';

await saveDatabase();
console.log('Migrations applied');
process.exit(0);
