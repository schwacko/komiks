require('dotenv').config();
const express = require('express');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const Database = require('better-sqlite3');
const QRCode = require('qrcode');
const nodemailer = require('nodemailer');
const PDFDocument = require('pdfkit');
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
db.exec(`
  CREATE TABLE IF NOT EXISTS pending_emails (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT,
    name TEXT,
    tickets_json TEXT,
    created_at TEXT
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
  const quantity = Math.min(parseInt(req.body.quantity) || 1, 2);
  const { name, email } = req.body;
  // Allowed test prices
  const allowedPrices = [15, 17];
  const requestedPrice = parseInt(req.body.price);
  const unitPrice = allowedPrices.includes(requestedPrice) ? requestedPrice : 15;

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
          unit_amount: unitPrice * 100
        },
        quantity
      }],
      mode: 'payment',
      return_url: `https://komikswarehouse.com/NYE-FLST-7x7/success.html?session_id={CHECKOUT_SESSION_ID}`,
      customer_creation: 'always',
      customer_email: email || undefined,
      metadata: { event: EVENT.name, customer_name: name || '', customer_email: email || '', price: String(unitPrice) }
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
    // Only process our ticket sales (ignore other payments on the same Stripe account)
    if (session.metadata?.event !== EVENT.name) {
      console.log('Ignoring non-ticket session:', session.id);
      return res.json({ received: true });
    }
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
  const name = session.metadata?.customer_name || session.customer_details?.name || 'Guest';
  const quantity = session.amount_total ? Math.round(session.amount_total / (parseInt(session.metadata?.price || EVENT.priceCzk) * 100)) : 1;
  const unitPrice = parseInt(session.metadata?.price || EVENT.priceCzk);

  console.log(`Fulfilling ${quantity} ticket(s) for ${email}`);

  const tickets = [];

  for (let i = 0; i < quantity; i++) {
    const code = generateTicketCode();

    try {
      db.prepare(`
        INSERT INTO tickets (code, email, name, stripe_session_id, amount, currency)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(code, email, name, session.id, unitPrice * 100, 'czk');

      const qrDataUrl = await QRCode.toDataURL(code, { width: 300, margin: 2 });
      tickets.push({ code, qrDataUrl, price: unitPrice });

      // Save to hosting CSV (persistent)
      try {
        await fetch('https://komikswarehouse.com/NYE-FLST-7x7/save-ticket.php', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            secret: 'komiks-secret-2026',
            code,
            name: name || '',
            email: email || '',
            price: String(unitPrice),
            session: session.id
          })
        });
      } catch (e) {
        console.error('Failed to save ticket to hosting:', e.message);
      }
    } catch (e) {
      console.error('Ticket creation error:', e);
    }
  }

  if (tickets.length > 0) {
    await sendTicketsEmail(email, name, tickets);
  }
}

async function generateTicketPDF(ticket) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A5', margin: 30 });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.fontSize(12).text('Komiks', { align: 'left' });
    doc.moveDown(0.3);
    doc.fontSize(22).font('Helvetica-Bold').text('KOMIKS NYE RAVE');
    doc.moveDown(0.8);

    doc.fontSize(11).font('Helvetica').text('31. 12. 2026');
    doc.text('22:00 – 08:00');
    doc.moveDown(0.4);
    doc.text('Gabriel Loci Monastery');
    doc.text('Praha – Smíchov');
    doc.moveDown(0.4);
    doc.text((ticket.price || 15) + ' CZK');

    // QR from data URL
    if (ticket.qrDataUrl) {
      const base64 = ticket.qrDataUrl.replace(/^data:image\/png;base64,/, '');
      const qrBuf = Buffer.from(base64, 'base64');
      doc.image(qrBuf, 280, 50, { width: 120 });
    }

    doc.moveDown(2);
    doc.fontSize(10).text(ticket.code, { align: 'right' });

    doc.moveDown(1.5);
    doc.moveTo(30, doc.y).lineTo(380, doc.y).stroke();
    doc.moveDown(0.5);
    doc.fontSize(9).text('Organizer');
    doc.text('Next Level Production s. r. o.');
    doc.text('Nad Svahem 15, Praha 4, 140 00');
    doc.text('info@komikswarehouse.com');
    doc.text('www.komikswarehouse.com');

    doc.end();
  });
}

async function sendTicketsEmail(to, name, tickets, attempt = 1) {
  const maxAttempts = 3;
  const ticketBlocks = tickets.map(t => `
    <div style="background:#fff;border-radius:16px;padding:32px 28px;margin:0;color:#111;border:1px solid #eee;">
      <div style="font-size:15px;font-weight:500;margin-bottom:6px;">Komiks</div>
      <div style="font-size:32px;font-weight:800;letter-spacing:-0.8px;margin:0 0 22px 0;line-height:1.1;">KOMIKS NYE RAVE</div>
      <table style="width:100%;border-collapse:collapse;">
        <tr>
          <td style="vertical-align:top;">
            <div style="display:flex;align-items:flex-start;margin-bottom:14px;">
              <span style="width:28px;display:inline-block;"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#111" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg></span>
              <div>
                <div style="font-weight:600;">31. 12. 2026</div>
                <div style="color:#555;font-size:14px;">22:00–08:00</div>
              </div>
            </div>
            <div style="display:flex;align-items:flex-start;margin-bottom:14px;">
              <span style="width:28px;display:inline-block;"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#111" stroke-width="2"><path d="M12 21s-7-5.5-7-11a7 7 0 1 1 14 0c0 5.5-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/></svg></span>
              <div>
                <div style="font-weight:600;">Gabriel Loci Monastery</div>
                <div style="color:#555;font-size:14px;">Praha – Smíchov</div>
              </div>
            </div>
            <div style="display:flex;align-items:center;">
              <span style="width:28px;display:inline-block;"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#111" stroke-width="2"><path d="M3 7h18v10H3z"/><path d="M7 7v10M17 7v10"/></svg></span>
              <div style="font-weight:600;">${t.price || 15} CZK</div>
            </div>
          </td>
          <td style="vertical-align:top;text-align:right;width:150px;padding-left:12px;">
            <img src="${t.qrDataUrl}" alt="QR" width="140" style="display:block;margin:0 0 0 auto;" />
            <div style="margin-top:10px;font-size:14px;letter-spacing:1.5px;font-weight:600;text-align:right;">${t.code}</div>
          </td>
        </tr>
      </table>
      <hr style="border:none;border-top:1px solid #eee;margin:24px 0 16px;">
      <div style="font-size:13px;color:#444;line-height:1.55;">
        <div style="font-weight:700;margin-bottom:2px;">Organizer</div>
        Next Level Production s. r. o.<br>
        Nad Svahem 15, Praha 4, 140 00<br>
        info@komikswarehouse.com<br>
        www.komikswarehouse.com
      </div>
    </div>
  `).join('');

  const html = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:560px;margin:0 auto;background:#fafafa;padding:24px 16px;">
      <p style="margin:0 0 12px;font-size:13px;color:#666;">Náhled lístku:</p>
      ${ticketBlocks}
      <p style="font-size:13px;color:#666;margin:16px 0 0;">
        Hi ${name}, thanks for your purchase. Show the QR code at the entrance.
      </p>
    </div>
  `;

  try {
    const attachments = [];
    for (const t of tickets) {
      try {
        const pdfBuf = await generateTicketPDF(t);
        attachments.push({
          filename: `ticket-${t.code}.pdf`,
          content: pdfBuf,
          contentType: 'application/pdf'
        });
      } catch (e) {
        console.error('PDF generation failed for', t.code, e.message);
      }
    }

    await transporter.sendMail({
      from: process.env.EMAIL_FROM || 'Komiks Warehouse <info@komikswarehouse.com>',
      to,
      cc: 'michalschwa@icloud.com',
      subject: `Tickets – ${EVENT.name} (${tickets.length})`,
      html,
      attachments
    });
    console.log(`Email with ${tickets.length} ticket(s) and PDF(s) sent to ${to}`);
  } catch (err) {
    console.error(`Email send failed (attempt ${attempt}/${maxAttempts}):`, err.message);
    if (attempt < maxAttempts) {
      await new Promise(r => setTimeout(r, 2000 * attempt));
      return sendTicketsEmail(to, name, tickets, attempt + 1);
    }
    // Store for later retry
    try {
      db.prepare(`INSERT OR IGNORE INTO pending_emails (email, name, tickets_json, created_at) VALUES (?, ?, ?, datetime('now'))`)
        .run(to, name, JSON.stringify(tickets.map(t => ({ code: t.code }))));
      console.log('Stored failed email for later retry:', to);
    } catch (e) {
      console.error('Could not store pending email:', e.message);
    }
  }
}

// Retry pending emails
app.get('/retry-emails', async (req, res) => {
  const pending = db.prepare('SELECT * FROM pending_emails').all();
  let sent = 0;
  for (const p of pending) {
    try {
      const codes = JSON.parse(p.tickets_json);
      const tickets = [];
      for (const c of codes) {
        const qrDataUrl = await QRCode.toDataURL(c.code, { width: 300, margin: 2 });
        tickets.push({ code: c.code, qrDataUrl });
      }
      await sendTicketsEmail(p.email, p.name, tickets);
      db.prepare('DELETE FROM pending_emails WHERE id = ?').run(p.id);
      sent++;
    } catch (e) {
      console.error('Retry failed for', p.email, e.message);
    }
  }
  res.json({ retried: pending.length, sent });
});

// Test email endpoint
app.get('/test-email', async (req, res) => {
  const to = req.query.to || 'schwa@beefrecords.net';
  try {
    const code = generateTicketCode();
    const qrDataUrl = await QRCode.toDataURL(code, { width: 220, margin: 1 });
    const tickets = [{ code, qrDataUrl }];
    await sendTicketsEmail(to, 'Test Buyer', tickets);
    console.log('Test email (real template) sent to', to);
    res.json({ ok: true, to, code });
  } catch (err) {
    console.error('Test email failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});
// Backfill price for old tickets (all were 15 CZK)
app.get('/backfill-prices', (req, res) => {
  const result = db.prepare("UPDATE tickets SET amount = 1500 WHERE amount IS NULL OR amount = 0").run();
  res.json({ updated: result.changes });
});

app.get('/export-tickets.csv', (req, res) => {
  const rows = db.prepare('SELECT code, name, email, purchased_at, amount FROM tickets ORDER BY purchased_at DESC').all();

  let csv = 'code,name,email,purchased_at,amount\n';
  rows.forEach(r => {
    csv += `"${r.code}","${(r.name || '').replace(/"/g, '""')}","${r.email || ''}","${r.purchased_at}","${(r.amount || 0) / 100}"\n`;
  });

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="komiks-tickets-goout.csv"');
  res.send(csv);
});

// PDF download for a session
app.get('/api/tickets/:sessionId.pdf', async (req, res) => {
  try {
    // Fetch tickets from hosting (persistent)
    const resp = await fetch('https://komikswarehouse.com/NYE-FLST-7x7/get-tickets.php?session=' + encodeURIComponent(req.params.sessionId));
    const tickets = await resp.json();
    if (!tickets.length) return res.status(404).send('No tickets');

    const PDFDocument = require('pdfkit');
    const QRCode = require('qrcode');
    const doc = new PDFDocument({ size: 'A5', margin: 30 });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="komiks-tickets.pdf"`);
    doc.pipe(res);

    for (let i = 0; i < tickets.length; i++) {
      if (i > 0) doc.addPage();
      const t = tickets[i];
      const qrDataUrl = await QRCode.toDataURL(t.code, { margin: 1, width: 300 });
      const base64 = qrDataUrl.replace(/^data:image\/png;base64,/, '');
      const qrBuf = Buffer.from(base64, 'base64');

      doc.fontSize(12).text('Komiks', { align: 'left' });
      doc.moveDown(0.3);
      doc.fontSize(22).font('Helvetica-Bold').text('KOMIKS NYE RAVE');
      doc.moveDown(0.8);
      doc.fontSize(11).font('Helvetica').text('31. 12. 2026');
      doc.text('22:00 – 08:00');
      doc.moveDown(0.4);
      doc.text('Gabriel Loci Monastery');
      doc.text('Praha – Smíchov');
      doc.moveDown(0.4);
      doc.text((t.price || 15) + ' CZK');
      doc.image(qrBuf, 280, 50, { width: 120 });
      doc.moveDown(2);
      doc.fontSize(10).text(t.code, { align: 'right' });
      doc.moveDown(1.5);
      doc.moveTo(30, doc.y).lineTo(380, doc.y).stroke();
      doc.moveDown(0.5);
      doc.fontSize(9).text('Organizer');
      doc.text('Next Level Production s. r. o.');
      doc.text('Nad Svahem 15, Praha 4, 140 00');
      doc.text('info@komikswarehouse.com');
      doc.text('www.komikswarehouse.com');
    }
    doc.end();
  } catch (e) {
    console.error(e);
    res.status(500).send('Error generating PDF');
  }
});
  try {
    const tickets = db.prepare('SELECT code, name, email FROM tickets WHERE stripe_session_id = ?').all(req.params.sessionId);
    if (!tickets.length) return res.status(404).send('No tickets');

    const PDFDocument = require('pdfkit');
    const QRCode = require('qrcode');
    const doc = new PDFDocument({ size: 'A5', margin: 30 });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="komiks-tickets.pdf"`);
    doc.pipe(res);

    for (let i = 0; i < tickets.length; i++) {
      if (i > 0) doc.addPage();
      const t = tickets[i];
      const qrDataUrl = await QRCode.toDataURL(t.code, { margin: 1, width: 300 });
      const base64 = qrDataUrl.replace(/^data:image\/png;base64,/, '');
      const qrBuf = Buffer.from(base64, 'base64');

      doc.fontSize(12).text('Komiks', { align: 'left' });
      doc.moveDown(0.3);
      doc.fontSize(22).font('Helvetica-Bold').text('KOMIKS NYE RAVE');
      doc.moveDown(0.8);
      doc.fontSize(11).font('Helvetica').text('31. 12. 2026');
      doc.text('22:00 – 08:00');
      doc.moveDown(0.4);
      doc.text('Gabriel Loci Monastery');
      doc.text('Praha – Smíchov');
      doc.moveDown(0.4);
      doc.text((ticket.price || 15) + ' CZK');
      doc.image(qrBuf, 280, 50, { width: 120 });
      doc.moveDown(2);
      doc.fontSize(10).text(t.code, { align: 'right' });
      doc.moveDown(1.5);
      doc.moveTo(30, doc.y).lineTo(380, doc.y).stroke();
      doc.moveDown(0.5);
      doc.fontSize(9).text('Organizer');
      doc.text('Next Level Production s. r. o.');
      doc.text('Nad Svahem 15, Praha 4, 140 00');
      doc.text('info@komikswarehouse.com');
      doc.text('www.komikswarehouse.com');
    }
    doc.end();
  } catch (e) {
    console.error(e);
    res.status(500).send('Error generating PDF');
  }
});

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
app.listen(PORT, async () => {
  console.log(`Komiks ticket server on http://localhost:${PORT}`);
  console.log(`Export: http://localhost:${PORT}/export-tickets.csv`);

  // Verify SMTP on startup
  try {
    await transporter.verify();
    console.log('SMTP connection verified');
  } catch (err) {
    console.error('SMTP verify failed on startup:', err.message);
  }
});
