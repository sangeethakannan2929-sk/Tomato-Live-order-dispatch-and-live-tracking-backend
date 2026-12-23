export function configFromEnv(env = process.env) {
  return {
    port: Number(env.PORT || 3000),
    dbPath: env.DB_PATH || './data/tomato.sqlite',
    jwtSecret: env.JWT_SECRET,
    webhookSecret: env.WEBHOOK_SECRET,
    evalEnabled: env.ENABLE_EVAL === 'true',
    mockPayments: env.ENABLE_MOCK_PAYMENTS === 'true',
    demoEnabled: env.ENABLE_DEMO === 'true',
    corsOrigins: (env.CORS_ORIGINS || '').split(',').map(origin => origin.trim()).filter(Boolean),
    radiusKm: Number(env.DISPATCH_RADIUS_KM || 8),
    offerMs: 30000,
    offlineMs: 60000,
    workerIntervalMs: 150,
    openaiKey: env.OPENAI_API_KEY,
    openaiModel: env.OPENAI_MODEL || 'gpt-4.1-mini',
    adminEmail: env.ADMIN_EMAIL,
    adminPassword: env.ADMIN_PASSWORD
  };
}
