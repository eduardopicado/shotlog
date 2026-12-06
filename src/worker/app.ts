import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { secureHeaders } from 'hono/secure-headers';
import { ZodError } from 'zod';
import { coffees } from './routes/coffees';
import { recipes } from './routes/recipes';
import { shots } from './routes/shots';
import { images } from './routes/images';
import { system } from './routes/system';
import { ai } from './routes/ai';
import { requireAccess, sameOriginOnly } from './security';

export type AppEnv = { Bindings: Env };

export const app = new Hono<AppEnv>().basePath('/api');

// Order matters: security headers on every response, then login, then CSRF.
app.use('*', secureHeaders({ crossOriginResourcePolicy: 'same-origin', referrerPolicy: 'no-referrer' }));
app.use('*', requireAccess);
app.use('*', sameOriginOnly);

app.route('/', system);
app.route('/coffees', coffees);
app.route('/', recipes);
app.route('/shots', shots);
app.route('/images', images);
app.route('/ai', ai);

app.notFound((c) => c.json({ error: 'Not found' }, 404));

app.onError((err, c) => {
  if (err instanceof ZodError) {
    return c.json({ error: 'Invalid request', details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) }, 400);
  }
  if (err instanceof HTTPException) {
    return c.json({ error: err.message || 'Request failed' }, err.status);
  }
  console.error(err);
  return c.json({ error: 'Internal error' }, 500);
});
