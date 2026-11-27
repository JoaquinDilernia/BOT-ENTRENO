import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import morgan from 'morgan';

import webhookRoutes from './routes/webhook.routes.js';
import knowledgeRoutes from './routes/knowledge.routes.js';
import conversationRoutes from './routes/conversation.routes.js';
import configRoutes, { brandRouter } from './routes/config.routes.js';
import customerRoutes from './routes/customer.routes.js';
import testRoutes from './routes/test.routes.js';
import authRoutes from './routes/auth.routes.js';
import labelRoutes from './routes/label.routes.js';
import statsRoutes, { waitingRouter } from './routes/stats.routes.js';
import quickReplyRoutes from './routes/quickreply.routes.js';
import templateRoutes from './routes/template.routes.js';
import costsRoutes from './routes/costs.routes.js';
import { initFirebase } from './services/firebase.service.js';
import areaRoutes from './routes/area.routes.js';
import campaignRoutes from './routes/campaign.routes.js';
import redirectRoutes from './routes/redirect.routes.js';
import tiendanubeRoutes from './routes/tiendanube.routes.js';
import mercadolibreRoutes from './routes/mercadolibre.routes.js';
import mercadolibreWebhookRoutes from './routes/mercadolibre-webhook.routes.js';
import { seedAgentsIfNeeded } from './services/auth.service.js';
import { seedAreasIfNeeded } from './services/area.service.js';
import { requireAuth, requireAtLeastAtencionCliente } from './middleware/requireAuth.js';
import { reconcileBotCarts } from './services/botCart.service.js';
import { closeIdleBotConversations } from './services/botAutoClose.js';
import { refreshRecentAttributions } from './services/campaign.service.js';

const app = express();
const PORT = process.env.PORT || 3001;

// Init Firebase
initFirebase();
seedAgentsIfNeeded().catch(err => console.error('[seed] Error seeding agents:', err));
seedAreasIfNeeded().catch(err => console.error('[seed] Error seeding areas:', err));

// Middleware
const allowedOrigins = [
  'http://localhost:5173',
  ...(process.env.FRONTEND_URL ? process.env.FRONTEND_URL.split(',').map(s => s.trim()) : []),
].filter(Boolean);

app.use(cors({
  origin: (origin, cb) => {
    if (!origin || allowedOrigins.includes(origin)) cb(null, true);
    else cb(new Error('CORS not allowed'));
  },
  credentials: true,
}));
app.use(morgan('dev'));

// Raw body para validación de firma Meta (debe ir antes del JSON parser)
app.use('/api/webhook', express.raw({ type: 'application/json' }));
// 1mb: una difusión a 2000 pedidos elegidos pesa ~140 KB (el default es 100 KB).
app.use(express.json({ limit: '1mb' }));

// Routes (public)
app.use('/api/webhook', webhookRoutes);
app.use('/api/auth', authRoutes);
// Redirect de links cortos de difusiones — lo clickea el destinatario final
// desde WhatsApp, no un agente logueado, así que va sin requireAuth.
app.use('/r', redirectRoutes);
// Notificaciones de Mercado Libre (preguntas, pedidos) — las manda ML, no un
// agente logueado. Integración en desarrollo, ver mercadolibre.service.js.
app.use('/api/mercadolibre-webhook', mercadolibreWebhookRoutes);

// Routes (protected)
// Operador can access: conversations (filtered), labels
// atencion_cliente + admin: all of the below
app.use('/api/conversations', requireAuth, conversationRoutes);
app.use('/api/labels', requireAuth, labelRoutes);

// Requires at least atencion_cliente
// Livianos y sin datos sensibles: los usa el panel de cualquier rol (operadores
// incluidos) para el nombre/color de marca y el contador de "esperando".
// Van antes de /api/config y /api/stats, que exigen atencion_cliente.
app.use('/api/config/brand',  requireAuth, brandRouter);
app.use('/api/stats/waiting', requireAuth, waitingRouter);

app.use('/api/knowledge',     requireAuth, requireAtLeastAtencionCliente, knowledgeRoutes);
app.use('/api/config',        requireAuth, requireAtLeastAtencionCliente, configRoutes);
// Un operador que atiende una conversación derivada necesita ver el perfil
// del cliente (contacto, notas) y poder actualizarlo — no es una acción de
// administración global como el resto de este bloque.
app.use('/api/customers',     requireAuth, customerRoutes);
app.use('/api/test',          requireAuth, requireAtLeastAtencionCliente, testRoutes);
app.use('/api/stats',         requireAuth, requireAtLeastAtencionCliente, statsRoutes);
app.use('/api/quick-replies', requireAuth, requireAtLeastAtencionCliente, quickReplyRoutes);
// Los operadores necesitan leer templates: Conversations.jsx los usa para el
// modal de "nueva conversación" (disponible para cualquier rol) — la
// restricción de escritura (crear/sincronizar/borrar) vive dentro del router.
app.use('/api/templates',     requireAuth, templateRoutes);
app.use('/api/costs',         requireAuth, requireAtLeastAtencionCliente, costsRoutes);
// El propio router ya restringe crear/editar/borrar a requireAdmin —
// la lectura la necesita cualquier operador para derivar conversaciones.
app.use('/api/areas',         requireAuth, areaRoutes);
app.use('/api/campaigns',     requireAuth, requireAtLeastAtencionCliente, campaignRoutes);
app.use('/api/tiendanube',    requireAuth, requireAtLeastAtencionCliente, tiendanubeRoutes);
app.use('/api/mercadolibre',  requireAuth, requireAtLeastAtencionCliente, mercadolibreRoutes);

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', version: '1.0.0', service: 'bot-entreno' });
});

app.listen(PORT, () => {
  console.log(`[server] BOT-ENTRENO corriendo en puerto ${PORT}`);
});

// Cada hora: cruza los carritos que armó el bot con los pedidos pagados de
// TiendaNube (estadística de carritos). Arranca un minuto después de levantar.
const runCartReconcile = () => reconcileBotCarts().catch(err => console.error('[botCart] Error cruzando carritos:', err.message));
setTimeout(runCartReconcile, 60 * 1000);
setInterval(runCartReconcile, 60 * 60 * 1000);

// Cada 30 min: archiva las charlas que atendió solo el bot y quedaron
// inactivas (ver botAutoClose.js) para que cuenten como resueltas por el bot.
const runAutoClose = () => closeIdleBotConversations().catch(err => console.error('[autoClose] Error:', err.message));
setTimeout(runAutoClose, 2 * 60 * 1000);
setInterval(runAutoClose, 30 * 60 * 1000);

// Cada 6 h: recalcula las ventas atribuidas a las difusiones de los últimos
// 8 días (cruza con los pedidos pagados de Tienda Nube desde el envío).
const runAttribution = () => refreshRecentAttributions().catch(err => console.error('[attribution] Error:', err.message));
setTimeout(runAttribution, 5 * 60 * 1000);
setInterval(runAttribution, 6 * 60 * 60 * 1000);

export default app;
