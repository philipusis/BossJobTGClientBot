const tables = 'services admins executors executor_services requests invitations notifications telegram_updates'.split(' ');
export class SchemaError extends Error {
  constructor() {
    super('Схема PostgreSQL неполная или занята посторонними объектами. Сначала запустите обновлённый админский бот для подготовки схемы.');
    this.code = 'SCHEMA_INCOMPLETE';
  }
}
export async function checkSchema(connection) {
  const { rows: [state] } = await connection.query(`SELECT current_schema() AS name,
    ARRAY(SELECT relname::text FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relkind IN ('r','p')) AS tables,
    (EXISTS(SELECT FROM pg_attribute WHERE attrelid=to_regclass(format('%I.requests',current_schema()))
      AND attname='client_comment' AND atttypid='text'::regtype AND NOT attisdropped)
     AND (SELECT count(*)=2 FROM pg_constraint WHERE conrelid=to_regclass(format('%I.requests',current_schema()))
       AND conname IN ('requests_at_least_one_contact','requests_comment_length') AND convalidated)
     AND NOT EXISTS(SELECT FROM pg_constraint WHERE conrelid=to_regclass(format('%I.requests',current_schema()))
       AND conname='requests_one_contact')) AS details_ready,
    EXISTS(SELECT FROM pg_attribute WHERE attrelid=to_regclass(format('%I.admins',current_schema()))
      AND attname='notify_new_requests' AND atttypid='boolean'::regtype AND attnotnull AND NOT attisdropped) AS subscriptions_ready,
    EXISTS(SELECT FROM pg_attribute WHERE attrelid=to_regclass(format('%I.admins',current_schema()))
      AND attname='notify_executor_registrations' AND atttypid='boolean'::regtype AND attnotnull AND NOT attisdropped) AS executor_subscriptions_ready,
    (EXISTS(SELECT FROM pg_attribute WHERE attrelid=to_regclass(format('%I.invitations',current_schema()))
      AND attname='executor_id' AND atttypid='bigint'::regtype AND NOT attisdropped)
     AND EXISTS(SELECT FROM pg_attribute WHERE attrelid=to_regclass(format('%I.executors',current_schema()))
      AND attname='telegram_user_id' AND NOT attnotnull AND NOT attisdropped)) AS manual_executors_ready,
    EXISTS(SELECT FROM pg_constraint WHERE conrelid=to_regclass(format('%I.requests',current_schema()))
      AND conname='requests_comment_length' AND convalidated
      AND pg_get_constraintdef(oid) LIKE '%char_length(client_comment) <= 3000%') AS comment_length_ready`);
  if (!state.name || state.name.startsWith('pg_') || state.name === 'information_schema') throw new SchemaError();
  if (!tables.every(name => state.tables.includes(name)) || !state.details_ready || !state.subscriptions_ready
      || !state.executor_subscriptions_ready || !state.manual_executors_ready || !state.comment_length_ready) {
    throw new SchemaError();
  }
}
