import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from './server/config.ts';
import { getDb } from './server/db.ts';
import { autoImportFromDataDirIfEmpty } from './server/datasetImporter.ts';
import { handleMcpHttpRequest } from './server/mcpServer.ts';
import { createApiRouter } from './server/routes.ts';

async function bootstrap() {
  // Initialize SQLite schema & auto-import from ./data/ only if empty and files exist
  getDb();
  try {
    const imported = autoImportFromDataDirIfEmpty();
    if (imported && (imported.importedRestaurants > 0 || imported.importedDishes > 0)) {
      console.log(
        `[Twiggy Genie] Imported dataset from ./data/: ${imported.importedRestaurants} restaurants, ${imported.importedDishes} dishes, ${imported.importedIntents} intents.`
      );
    }
  } catch (err) {
    console.warn('[Twiggy Genie] Failed to auto-import dataset from ./data/:', err instanceof Error ? err.message : err);
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '5mb' }));

  // Scoped CORS for external MCP/eval clients when ALLOWED_ORIGINS is explicitly configured
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && CONFIG.allowedOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,Accept,Mcp-Session-Id');
      res.setHeader('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // Remote Streamable HTTP MCP Server
  app.all('/mcp', (req, res) => {
    void handleMcpHttpRequest(req, res);
  });

  // REST API
  app.use('/api', createApiRouter());

  // Frontend serving (Vite dev middleware in development, static dist in production)
  const isProd = process.env.NODE_ENV === 'production';
  const distDir = path.resolve(process.cwd(), 'dist');

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    app.get('/', (_req, res) => {
      res.status(503).send('Frontend build not found. Run npm run build first.');
    });
  }

  app.listen(CONFIG.port, '0.0.0.0', () => {
    console.log(`[Twiggy Genie] Server running on http://localhost:${CONFIG.port}`);
    console.log(`[Twiggy Genie] MCP Streamable HTTP endpoint: http://localhost:${CONFIG.port}/mcp`);
  });
}

void bootstrap();
