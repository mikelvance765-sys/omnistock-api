import dotenv from 'dotenv';
dotenv.config({ path: '.env.local' });
import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';
const sql = neon(process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL);
const text = fs.readFileSync('schema.sql', 'utf8').split('\n').filter(l => !l.trim().startsWith('--')).join('\n');
const stmts = text.split(';').map(s => s.trim()).filter(s => s && !s.startsWith('--'));
for (const s of stmts) {
  await sql.query(s);
  console.log('OK:', s.slice(0, 60).replace(/\s+/g, ' '));
}
const tables = await sql`SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY 1`;
console.log('TABLES:', tables.map(t => t.table_name).join(', '));
