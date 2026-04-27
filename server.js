require('dotenv').config();
const express    = require('express');
const cors       = require('cors');
const bodyParser = require('body-parser');
const axios      = require('axios');
const { v4: uuidv4 } = require('uuid');

const app  = express();
const PORT = process.env.PORT || 3000;

// ── MIDDLEWARE ────────────────────────────────────────────────────────────────
app.use(cors({
  origin: [
    process.env.FRONTEND_URL || '*',
    'http://localhost:8080',
    'http://127.0.0.1:8080'
  ],
  methods: ['GET','POST'],
  allowedHeaders: ['Content-Type','Authorization']
}));
app.use(bodyParser.json());
app.use(express.static('public')); // serve frontend if needed

// ── IN-MEMORY DB (replace with real DB like Supabase/MongoDB in production) ──
let orders   = [];
let payments = [];

// ── HELPERS ───────────────────────────────────────────────────────────────────
const MPESA_BASE = process.env.MPESA_ENV === 'production'
  ? 'https://api.safaricom.co.ke'
  : 'https://sandbox.safaricom.co.ke';

// Get M-Pesa OAuth token
async function getMpesaToken() {
  const key    = process.env.MPESA_CONSUMER_KEY;
  const secret = process.env.MPESA_CONSUMER_SECRET;
  const creds  = Buffer.from(`${key}:${secret}`).toString('base64');
  const res    = await axios.get(`${MPESA_BASE}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: `Basic ${creds}` }
  });
  return res.data.access_token;
}

// Generate M-Pesa STK password
function getMpesaPassword() {
  const ts       = getTimestamp();
  const shortcode = process.env.MPESA_SHORTCODE;
  const passkey  = process.env.MPESA_PASSKEY;
  const raw      = `${shortcode}${passkey}${ts}`;
  return { password: Buffer.from(raw).toString('base64'), timestamp: ts };
}

function getTimestamp() {
  return new Date().toISOString().replace(/[-T:.Z]/g,'').slice(0,14);
}

// Format phone → 254XXXXXXXXX
function formatPhone(phone) {
  let p = phone.replace(/\D/g,'');
  if (p.startsWith('0'))  p = '254' + p.slice(1);
  if (p.startsWith('+'))  p = p.slice(1);
  if (!p.startsWith('254')) p = '254' + p;
  return p;
}

// ── ROUTES ────────────────────────────────────────────────────────────────────

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString(), env: process.env.MPESA_ENV });
});

// ── ORDERS ────────────────────────────────────────────────────────────────────
app.post('/api/orders', (req, res) => {
  const { kg, price, loc, locName, locFee, name, phone, notes, sub, total } = req.body;
  if (!kg || !loc || !name || !phone) return res.status(400).json({ error: 'Missing required fields' });

  const order = {
    id:        'JH-' + Math.floor(100000 + Math.random() * 900000),
    kg, price, loc, locName, locFee, name, phone, notes,
    sub, total, status: 'pending',
    paymentStatus: 'unpaid',
    createdAt: Date.now(), updatedAt: Date.now()
  };
  orders.unshift(order);
  console.log(`[ORDER] New order: ${order.id} - ${name} - ${kg}kg - KSh ${total}`);
  res.json({ success: true, order });
});

app.get('/api/orders', (req, res) => {
  const { pin } = req.query;
  if (pin !== process.env.ADMIN_PIN) return res.status(401).json({ error: 'Unauthorized' });
  res.json({ orders });
});

app.get('/api/orders/:id', (req, res) => {
  const order = orders.find(o => o.id === req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  res.json({ order });
});

app.patch('/api/orders/:id/status', (req, res) => {
  const { pin, status } = req.body;
  if (pin !== process.env.ADMIN_PIN) return res.status(401).json({ error: 'Unauthorized' });
  const validStatuses = ['pending','confirmed','packaged','delivered'];
  if (!validStatuses.includes(status)) return res.status(400).json({ error: 'Invalid status' });

  const idx = orders.findIndex(o => o.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Order not found' });

  orders[idx] = { ...orders[idx], status, updatedAt: Date.now() };
  console.log(`[ORDER] ${req.params.id} status → ${status}`);
  res.json({ success: true, order: orders[idx] });
});

// ── M-PESA STK PUSH ───────────────────────────────────────────────────────────
app.post('/api/mpesa/stkpush', async (req, res) => {
  const { orderId, phone, amount } = req.body;
  if (!orderId || !phone || !amount) return res.status(400).json({ error: 'Missing fields' });

  const order = orders.find(o => o.id === orderId);
  if (!order) return res.status(404).json({ error: 'Order not found' });

  try {
    const token               = await getMpesaToken();
    const { password, timestamp } = getMpesaPassword();
    const formattedPhone      = formatPhone(phone);
    const amountInt           = Math.ceil(parseFloat(amount));

    // Till = CustomerBuyGoodsOnline | Paybill = CustomerPayBillOnline
    const isTill = process.env.MPESA_TYPE === 'till';
    const stkPayload = {
      BusinessShortCode: process.env.MPESA_SHORTCODE,
      Password:          password,
      Timestamp:         timestamp,
      TransactionType:   isTill ? 'CustomerBuyGoodsOnline' : 'CustomerPayBillOnline',
      Amount:            amountInt,
      PartyA:            formattedPhone,
      PartyB:            process.env.MPESA_SHORTCODE,
      PhoneNumber:       formattedPhone,
      CallBackURL:       process.env.MPESA_CALLBACK_URL,
      AccountReference:  isTill ? 'JabaHub' : orderId,
      TransactionDesc:   `JabaHub Order ${orderId}`
    };

    const stkRes = await axios.post(`${MPESA_BASE}/mpesa/stkpush/v1/processrequest`, stkPayload, {
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    });

    const { CheckoutRequestID, ResponseCode, CustomerMessage } = stkRes.data;

    if (ResponseCode === '0') {
      // Store pending payment
      payments.push({
        id: uuidv4(), orderId, checkoutRequestId: CheckoutRequestID,
        phone: formattedPhone, amount: amountInt,
        status: 'pending', createdAt: Date.now()
      });
      // Update order payment status
      const idx = orders.findIndex(o => o.id === orderId);
      if (idx !== -1) orders[idx].paymentStatus = 'pending';

      console.log(`[MPESA] STK Push sent: ${orderId} - ${formattedPhone} - KSh ${amountInt}`);
      res.json({ success: true, checkoutRequestId: CheckoutRequestID, message: CustomerMessage });
    } else {
      res.status(400).json({ error: 'STK Push failed', details: stkRes.data });
    }

  } catch (err) {
    console.error('[MPESA ERROR]', err.response?.data || err.message);
    // Return sandbox-friendly response for development
    if (process.env.MPESA_ENV === 'sandbox') {
      const fakeId = 'ws_CO_' + Date.now();
      payments.push({ id: uuidv4(), orderId, checkoutRequestId: fakeId, phone, amount, status: 'pending', createdAt: Date.now() });
      const idx = orders.findIndex(o => o.id === orderId);
      if (idx !== -1) orders[idx].paymentStatus = 'pending';
      return res.json({ success: true, checkoutRequestId: fakeId, message: 'Success. Request accepted for processing (sandbox)' });
    }
    res.status(500).json({ error: 'Payment request failed', message: err.response?.data?.errorMessage || err.message });
  }
});

// ── M-PESA CALLBACK (Safaricom calls this after payment) ─────────────────────
app.post('/api/mpesa/callback', (req, res) => {
  const { Body } = req.body;
  if (!Body?.stkCallback) return res.json({ ResultCode: 0, ResultDesc: 'Accepted' });

  const { ResultCode, ResultDesc, CheckoutRequestID, CallbackMetadata } = Body.stkCallback;
  console.log(`[MPESA CALLBACK] ${CheckoutRequestID} - Code: ${ResultCode} - ${ResultDesc}`);

  const pIdx = payments.findIndex(p => p.checkoutRequestId === CheckoutRequestID);
  if (pIdx === -1) return res.json({ ResultCode: 0, ResultDesc: 'Accepted' });

  if (ResultCode === 0) {
    // Payment successful
    const meta = {};
    CallbackMetadata?.Item?.forEach(item => { meta[item.Name] = item.Value; });

    payments[pIdx] = {
      ...payments[pIdx], status: 'paid',
      mpesaCode: meta.MpesaReceiptNumber,
      paidAt: Date.now(), amount: meta.Amount, phone: meta.PhoneNumber
    };

    // Update order
    const oIdx = orders.findIndex(o => o.id === payments[pIdx].orderId);
    if (oIdx !== -1) {
      orders[oIdx].paymentStatus = 'paid';
      orders[oIdx].mpesaCode     = meta.MpesaReceiptNumber;
      orders[oIdx].paidAt        = Date.now();
      orders[oIdx].status        = 'confirmed'; // auto-confirm on payment
      console.log(`[MPESA] Payment confirmed: ${orders[oIdx].id} - ${meta.MpesaReceiptNumber}`);
    }
  } else {
    // Payment failed/cancelled
    payments[pIdx].status = ResultCode === 1032 ? 'cancelled' : 'failed';
    const oIdx = orders.findIndex(o => o.id === payments[pIdx].orderId);
    if (oIdx !== -1) orders[oIdx].paymentStatus = 'unpaid';
    console.log(`[MPESA] Payment failed: ${payments[pIdx].orderId} - ${ResultDesc}`);
  }

  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

// Check payment status (frontend polls this)
app.get('/api/mpesa/status/:checkoutRequestId', async (req, res) => {
  const payment = payments.find(p => p.checkoutRequestId === req.params.checkoutRequestId);
  if (!payment) return res.status(404).json({ error: 'Payment not found' });
  const order = orders.find(o => o.id === payment.orderId);
  res.json({ payment, order });
});

// ── M-PESA PRICE ──────────────────────────────────────────────────────────────
let currentPrice = 90;
app.get('/api/price',      (req, res) => res.json({ price: currentPrice }));
app.post('/api/price', (req, res) => {
  const { pin, price } = req.body;
  if (pin !== process.env.ADMIN_PIN) return res.status(401).json({ error: 'Unauthorized' });
  if (!price || price < 1)           return res.status(400).json({ error: 'Invalid price' });
  currentPrice = price;
  console.log(`[PRICE] Updated to KSh ${price}/kg`);
  res.json({ success: true, price: currentPrice });
});

// ── START ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`
╔══════════════════════════════════════╗
║   🌿 JabaHub Backend Running         ║
║   Port: ${PORT}                         ║
║   M-Pesa: ${(process.env.MPESA_ENV || 'sandbox').padEnd(22)}║
╚══════════════════════════════════════╝
  `);
});

module.exports = app;
