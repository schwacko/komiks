require('dotenv').config();
const express = require('express');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const Database = require('better-sqlite3');
const QRCode = require('qrcode');
const nodemailer = require('nodemailer');
const crypto = require('crypto');
const path = require('path');

const app = express();

// CORS for Netlify frontend
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// JSON parser for all routes except webhook
app.use((req, res, next) => {
  if (req.originalUrl === '/webhook') return next();
  express.json()(req, res, next);
});
app.use(express.static(path.join(__dirname, 'public')));

// SQLite DB
const db = new Database('tickets.db');
db.exec(`
  CREATE TABLE IF NOT EXISTS tickets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT UNIQUE NOT NULL,
    email TEXT,
    name TEXT,
    stripe_session_id TEXT,
    amount INTEGER,
    currency TEXT,
    purchased_at TEXT DEFAULT (datetime('now')),
    used INTEGER DEFAULT 0
  )
`);

// Email transporter
const transporter = nodemailer.createTransport({
  host: process.env.EMAIL_HOST || 'smtp.cesky-hosting.cz',
  port: parseInt(process.env.EMAIL_PORT || '465'),
  secure: true,
  auth: {
    user: process.env.EMAIL_USER || 'info@komikswarehouse.com',
    pass: process.env.EMAIL_PASS
  }
});

// Event config (uprav podle potřeby)
const EVENT = {
  name: 'KOMIKS NYE RAVE',
  date: '31. 12. 2026 · 22:00 – 08:00',
  location: 'Gabriel Loci Monastery, Praha – Smíchov',
  priceCzk: 15
};

function generateTicketCode() {
  return 'KW-' + crypto.randomBytes(4).toString('hex').toUpperCase();
}

// Create Checkout Session (Embedded)
app.post('/create-checkout-session', async (req, res) => {
  const quantity = Math.min(parseInt(req.body.quantity) || 1, 5);
  const { name, email } = req.body;

  try {
    const session = await stripe.checkout.sessions.create({
      ui_mode: 'embedded',
      line_items: [{
        price_data: {
          currency: 'czk',
          product_data: {
            name: `${EVENT.name} – Vstupenka`,
            description: `${EVENT.date} · ${EVENT.location}`
          },
          unit_amount: EVENT.priceCzk * 100
        },
        quantity
      }],
      mode: 'payment',
      return_url: `https://komiks-nye-rave.netlify.app/success.html?session_id={CHECKOUT_SESSION_ID}`,
      customer_creation: 'always',
      customer_email: email || undefined,
      metadata: { event: EVENT.name, customer_name: name || '', customer_email: email || '' }
    });

    res.json({ clientSecret: session.client_secret });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Webhook – hlavní logika po úspěšné platbě
app.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const sig = req.headers['stripe-signature'];
  let event;

  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Webhook signature error:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    console.log('Webhook received for session:', session.id);
    try {
      await fulfillTicket(session);
    } catch (e) {
      console.error('fulfillTicket error:', e.message);
    }
  }

  res.json({ received: true });
});

async function fulfillTicket(session) {
  const email = session.customer_details?.email || session.customer_email;
  const name = session.customer_details?.name || 'Guest';
  const quantity = session.amount_total ? Math.round(session.amount_total / (EVENT.priceCzk * 100)) : 1;

  console.log(`Fulfilling ${quantity} ticket(s) for ${email}`);

  const tickets = [];

  for (let i = 0; i < quantity; i++) {
    const code = generateTicketCode();

    try {
      db.prepare(`
        INSERT INTO tickets (code, email, name, stripe_session_id, amount, currency)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(code, email, name, session.id, EVENT.priceCzk * 100, 'czk');

      const qrDataUrl = await QRCode.toDataURL(code, { width: 300, margin: 2 });
      tickets.push({ code, qrDataUrl });
    } catch (e) {
      console.error('Ticket creation error:', e);
    }
  }

  if (tickets.length > 0) {
    await sendTicketsEmail(email, name, tickets);
  }
}

async function sendTicketsEmail(to, name, tickets) {
  const ticketBlocks = tickets.map(t => `
    <div style="text-align: center; margin: 24px 0; padding: 16px; border: 1px solid #333; border-radius: 8px;">
      <img src="${t.qrDataUrl}" alt="QR" width="220" />
      <p style="font-size: 20px; letter-spacing: 2px; font-weight: bold; margin-top: 8px;">${t.code}</p>
    </div>
  `).join('');

  const html = `
    <div style="font-family: sans-serif; max-width: 520px; margin: 0 auto; background: #111; color: #eee; padding: 24px; border-radius: 12px;">
      <h1 style="color: #ff2d55;">KOMIKS NYE RAVE</h1>
      <p>Hi ${name},</p>
      <p>Thanks for your purchase. Here ${tickets.length > 1 ? 'are your tickets' : 'is your ticket'}:</p>
      ${ticketBlocks}
      <p><strong>Event:</strong> KOMIKS NYE RAVE ✞ Gabriel Loci Monastery<br>
      <strong>Date:</strong> 31. 12. 2026<br>
      <strong>Time:</strong> 22:00 – 08:00<br>
      <strong>Location:</strong> Gabriel Loci, Praha – Smíchov<br>
      <strong>Price:</strong> 15 CZK (test price)</p>
      <p>Show these QR codes or the codes at the entrance. Valid together with tickets from GoOut.cz.</p>
      <hr style="border: none; border-top: 1px solid #333; margin: 20px 0;">
      <p style="font-size: 13px; color: #aaa;">
        <strong>Organizer:</strong><br>
        Next Level Production s. r. o.<br>
        Nad Svahem 15<br>
        Praha 4, 140 00<br>
        IČO: 62955098<br>
        www.komikswarehouse.com
      </p>
      <p style="color: #888; font-size: 13px;">This is your purchase confirmation. Please keep it.</p>
    </div>
  `;

  try {
    await transporter.sendMail({
      from: process.env.EMAIL_FROM || 'Komiks Tickets <tickets@komiks.cz>',
      to,
      subject: `Tickets – ${EVENT.name} (${tickets.length})`,
      html
    });
    console.log(`Email with ${tickets.length} ticket(s) sent to ${to}`);
  } catch (err) {
    console.error('Email send failed:', err.message);
  }
}

// Test email endpoint
app.get('/test-email', async (req, res) => {
  const to = req.query.to || 'schwa@beefrecords.net';
  try {
    const code = generateTicketCode();
    const qrDataUrl = await QRCode.toDataURL(code, { width: 200, margin: 1 });
    const html = `
      <div style="font-family: sans-serif; max-width: 400px; margin: 0 auto; background: #111; color: #eee; padding: 24px;">
        <h2 style="text-align: center;">KOMIKS NYE RAVE</h2>
        <p style="text-align: center;">31. 12. 2026 · 22:00 – 08:00<br>Gabriel Loci Monastery</p>
        <p style="text-align: center;"><img src="${qrDataUrl}" alt="QR"></p>
        <p style="text-align: center; font-size: 1.2rem;"><strong>${code}</strong></p>
        <p style="text-align: center; font-size: 0.85rem;">Test ticket · Next Level Production s.r.o.</p>
      </div>
    `;
    await transporter.sendMail({
      from: process.env.EMAIL_FROM || 'Komiks Tickets <info@komikswarehouse.com>',
      to,
      subject: 'TEST – Ticket KOMIKS NYE RAVE',
      html
    });
    console.log('Test email sent to', to);
    res.json({ ok: true, to, code });
  } catch (err) {
    console.error('Test email failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});
app.get('/export-tickets.csv', (req, res) => {
  const rows = db.prepare('SELECT code, name, email, purchased_at FROM tickets ORDER BY purchased_at DESC').all();

  let csv = 'code,name,email,purchased_at\n';
  rows.forEach(r => {
    csv += `"${r.code}","${(r.name || '').replace(/"/g, '""')}","${r.email || ''}","${r.purchased_at}"\n`;
  });

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="komiks-tickets-goout.csv"');
  res.send(csv);
});

// Success page data (optional)
app.get('/api/session/:id', async (req, res) => {
  try {
    const session = await stripe.checkout.sessions.retrieve(req.params.id);
    const tickets = db.prepare('SELECT code FROM tickets WHERE stripe_session_id = ?').all(req.params.id);
    res.json({ email: session.customer_details?.email, tickets: tickets.map(t => t.code) });
  } catch (e) {
    res.status(404).json({ error: 'Not found' });
  }
});

const PORT = process.env.PORT || 4242;
app.listen(PORT, () => {
  console.log(`Komiks ticket server on http://localhost:${PORT}`);
  console.log(`Export: http://localhost:${PORT}/export-tickets.csv`);
});
