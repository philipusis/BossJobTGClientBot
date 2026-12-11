// Structural catalog snapshot only: never reads application rows or sequence values.
// A read-only transaction fixes search_path for PostgreSQL definition deparsers.
export async function schemaSnapshot(db, schema) {
  const connection = await db.connect();
  try {
    await connection.query('BEGIN READ ONLY');
    await connection.query("SELECT set_config('search_path',quote_ident($1)||',pg_catalog',true)", [schema]);
    const { rows: [{ snapshot }] } = await connection.query(`WITH relations AS (
      SELECT * FROM pg_class WHERE relnamespace=$1::text::regnamespace
    ), tables AS (SELECT * FROM relations WHERE relkind IN ('r','p'))
    SELECT jsonb_build_object(
      'tables', (SELECT jsonb_agg(jsonb_build_object('name',relname,'kind',relkind,
        'persistence',relpersistence,'rls',relrowsecurity,'force_rls',relforcerowsecurity,
        'options',reloptions,'comment',obj_description(oid,'pg_class')) ORDER BY relname) FROM tables),
      'columns', (SELECT jsonb_agg(jsonb_build_object('table',c.relname,'name',a.attname,
        'position',a.attnum,'type',format_type(a.atttypid,a.atttypmod),'not_null',a.attnotnull,
        'identity',a.attidentity,'generated',a.attgenerated,'default',pg_get_expr(d.adbin,d.adrelid),
        'collation',CASE WHEN a.attcollation=0 THEN NULL ELSE a.attcollation::regcollation::text END,
        'comment',col_description(c.oid,a.attnum)) ORDER BY c.relname,a.attnum)
        FROM tables c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
        LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum),
      'constraints', (SELECT jsonb_agg(jsonb_build_object('table',c.relname,'name',k.conname,
        'type',k.contype,'definition',pg_get_constraintdef(k.oid,false),'validated',k.convalidated,
        'deferrable',k.condeferrable,'deferred',k.condeferred) ORDER BY c.relname,k.conname)
        FROM tables c JOIN pg_constraint k ON k.conrelid=c.oid),
      'indexes', (SELECT jsonb_agg(jsonb_build_object('name',i.relname,
        'definition',replace(pg_get_indexdef(i.oid),quote_ident($1)||'.','<schema>.'),
        'valid',x.indisvalid,'ready',x.indisready,'clustered',x.indisclustered,
        'replica_identity',x.indisreplident,'options',i.reloptions) ORDER BY i.relname)
        FROM relations i JOIN pg_index x ON x.indexrelid=i.oid),
      'sequences', (SELECT jsonb_agg(jsonb_build_object('name',c.relname,
        'type',format_type(s.seqtypid,NULL),'start',s.seqstart,'increment',s.seqincrement,
        'min',s.seqmin,'max',s.seqmax,'cache',s.seqcache,'cycle',s.seqcycle,
        'owned_table',t.relname,'owned_column',a.attname,'dependency',d.deptype) ORDER BY c.relname)
        FROM relations c JOIN pg_sequence s ON s.seqrelid=c.oid
        LEFT JOIN pg_depend d ON d.classid='pg_class'::regclass AND d.objid=c.oid
          AND d.refclassid='pg_class'::regclass AND d.deptype IN ('a','i')
        LEFT JOIN pg_class t ON t.oid=d.refobjid
        LEFT JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=d.refobjsubid),
      'triggers', (SELECT jsonb_agg(jsonb_build_object('table',c.relname,'name',t.tgname,
        'enabled',t.tgenabled,'definition',pg_get_triggerdef(t.oid)) ORDER BY c.relname,t.tgname)
        FROM tables c JOIN pg_trigger t ON t.tgrelid=c.oid WHERE NOT t.tgisinternal),
      'policies', (SELECT jsonb_agg(jsonb_build_object('table',c.relname,'name',p.polname,
        'permissive',p.polpermissive,'roles',p.polroles,'command',p.polcmd,
        'using',pg_get_expr(p.polqual,p.polrelid),'check',pg_get_expr(p.polwithcheck,p.polrelid)) ORDER BY c.relname,p.polname)
        FROM tables c JOIN pg_policy p ON p.polrelid=c.oid),
      'other_relations', (SELECT jsonb_agg(jsonb_build_object('name',relname,'kind',relkind) ORDER BY relname)
        FROM relations WHERE relkind NOT IN ('r','p','i','I','S')),
      'routines', (SELECT jsonb_agg(jsonb_build_object('name',proname,'kind',prokind,
        'arguments',pg_get_function_identity_arguments(oid)) ORDER BY proname,oid)
        FROM pg_proc WHERE pronamespace=$1::text::regnamespace)
    ) AS snapshot`, [schema]);
    await connection.query('COMMIT');
    return snapshot;
  } catch (error) {
    try { await connection.query('ROLLBACK'); } catch { /* Discard session. */ }
    throw error;
  } finally { connection.release(true); }
}
export function schemaDifferences(expected, actual) {
  return Object.keys(expected).filter(key => JSON.stringify(expected[key]) !== JSON.stringify(actual[key]));
}
