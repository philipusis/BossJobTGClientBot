import { localDatabase } from '../test/local-db.js';
import { schemaSnapshot, schemaDifferences } from '../test/schema-snapshot.js';
import { ensureSchema } from '../src/schema.js';
import { createLogger, setLogger, safeCode } from '../src/logger.js';
setLogger(createLogger('silent'));
let fixture;
try {
  fixture = await localDatabase({ empty: true });
  await ensureSchema(fixture.db);
  const expected = await schemaSnapshot(fixture.db, fixture.schema);
  const actual = await schemaSnapshot(fixture.db, 'public');
  const differences = schemaDifferences(expected, actual);
  console.log(JSON.stringify({ matching: !differences.length, different_sections: differences,
    tables: actual.tables?.length, columns: actual.columns?.length,
    constraints: actual.constraints?.length, indexes: actual.indexes?.length, sequences: actual.sequences?.length }));
  if (differences.includes('columns')) {
    for (const column of expected.columns) {
      const current = actual.columns.find(c => c.table === column.table && c.name === column.name);
      const fields = current ? Object.keys(column).filter(key => JSON.stringify(column[key]) !== JSON.stringify(current[key])) : ['missing'];
      if (fields.length) console.log(JSON.stringify({ table: column.table, column: column.name, different_fields: fields,
        ...(fields.includes('position') ? { expected_position: column.position, actual_position: current.position } : {}) }));
    }
  }
  if (differences.length) process.exitCode = 1;
} catch (error) {
  console.error(JSON.stringify({ ok: false, code: safeCode(error) })); process.exitCode = 1;
} finally { await fixture?.close(); }
