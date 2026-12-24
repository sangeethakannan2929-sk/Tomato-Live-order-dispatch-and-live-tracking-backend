export function configFromEnv(env = process.env) {
  return {
    port: Number(env.PORT || 3000),
    production: env.NODE_ENV === 'production',
    databaseUrl: env.DATABASE_URL,
    jwtSecret: env.JWT_SECRET,
    webhookSecret: env.WEBHOOK_SECRET,
    evalEnabled: env.ENABLE_EVAL === 'true',
    mockPayments: env.ENABLE_MOCK_PAYMENTS === 'true',
    demoEnabled: env.ENABLE_DEMO === 'true',
    demoSandboxEnabled: env.ENABLE_DEMO_SANDBOX === 'true',
    demoDatabaseUrl: env.DEMO_DATABASE_URL,
    demoJwtSecret: env.DEMO_JWT_SECRET,
    demoWebhookSecret: env.DEMO_WEBHOOK_SECRET,
    corsOrigins: (env.CORS_ORIGINS || '').split(',').map(origin => origin.trim()).filter(Boolean),
    radiusKm: Number(env.DISPATCH_RADIUS_KM || 8),
    offerMs: 30000,
    offlineMs: 60000,
    aiApiKey: env.AI_API_KEY || env.OPENAI_API_KEY,
    aiBaseUrl: env.AI_BASE_URL || env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
    aiModel: env.AI_MODEL || env.OPENAI_MODEL || 'gpt-4.1-mini',
    adminEmail: env.ADMIN_EMAIL,
    adminPassword: env.ADMIN_PASSWORD
  };
}
