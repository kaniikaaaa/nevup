import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { notFound } from '../lib/http.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPORT_PATH = path.resolve(__dirname, '..', '..', 'load', 'results.html');

// Public-readable so the submission form's "URL to HTML load test report" field
// can point at the live deployment without auth.
export default async function (app) {
  app.get('/load/results.html', { config: { public: true } }, async (req, reply) => {
    try {
      const html = await readFile(REPORT_PATH, 'utf8');
      reply.header('content-type', 'text/html; charset=utf-8').send(html);
    } catch {
      return notFound(reply, req.traceId, 'Load test report not found.');
    }
  });
}
