import { Redis } from '@upstash/redis';

// Instance Redis paresseuse (remplaçable dans les tests locaux).
let instance = null;

export function redis() {
  if (!instance) instance = Redis.fromEnv();
  return instance;
}

export function __setRedisForTests(mock) {
  instance = mock;
}
