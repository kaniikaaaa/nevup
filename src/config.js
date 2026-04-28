const required = (name) => {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
};

const port = Number(process.env.PORT || 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error(`Invalid PORT: ${process.env.PORT}`);
}

export const config = {
  port,
  env: process.env.NODE_ENV || 'development',
  logLevel: process.env.LOG_LEVEL || 'info',
  databaseUrl: required('DATABASE_URL'),
  redisUrl: required('REDIS_URL'),
  jwtSecret: required('JWT_SECRET'),
  seedOnStart: process.env.SEED_ON_START === 'true',
  seedFile: process.env.SEED_FILE || './data/nevup_seed_dataset.csv',
  tradeEventsStream: process.env.TRADE_EVENTS_STREAM || 'trade.events',
  consumerGroup: process.env.CONSUMER_GROUP || 'metrics-workers',
};
