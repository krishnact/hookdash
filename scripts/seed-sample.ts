import { closeDatabase, initDatabase } from '../src/db/connection.js';
import { seedSampleOrganizations } from '../src/db/seed-sample.js';

const pool = await initDatabase();
try {
  await seedSampleOrganizations(pool);
} finally {
  await closeDatabase();
}
