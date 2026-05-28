const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const nodemailer = require('nodemailer');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const dns = require('dns');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 5000;

try {
  dns.setDefaultResultOrder('ipv4first');
} catch (err) {
  console.warn('Could not set DNS result order to ipv4first:', err.message);
}

const isProduction = process.env.NODE_ENV === 'production';
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

// Basic hardening middleware
app.disable('x-powered-by');
app.use(helmet());
app.use(express.json({ limit: '50kb' }));
app.use(
  cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      if (!isProduction) return callback(null, true);
      if (allowedOrigins.includes(origin)) return callback(null, true);
      return callback(new Error('Not allowed by CORS'));
    }
  })
);
app.use(
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false
  })
);

// 1. MongoDB Connection
const mongoURI = process.env.MONGO_URI;

async function connectDB() {
  if (!mongoURI) {
    console.error('MONGO_URI missing in .env file');
    return;
  }
  try {
    await mongoose.connect(mongoURI, { serverSelectionTimeoutMS: 10000 });
    console.log('MongoDB Connected successfully!');
  } catch (err) {
    console.error('Database connection error:', err.message);
  }
}

connectDB();

app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    dbConnected: mongoose.connection.readyState === 1
  });
});

// 2. Database Schema (Contact form — fullName, email, phone, country, message)
const enquirySchema = new mongoose.Schema({
  fullName: { type: String, required: true },
  email: { type: String, required: true },
  phone: String,
  country: String,
  message: { type: String, required: true },
  createdAt: { type: Date, default: Date.now }
});

const Enquiry = mongoose.model('Enquiry', enquirySchema);

const quoteSchema = new mongoose.Schema({
  fullName: { type: String, required: true },
  companyName: String,
  businessEmail: { type: String, required: true },
  phoneNumber: { type: String, required: true },
  productType: { type: String, required: true },
  monthlyRequirement: { type: String, required: true },
  requirementNotes: String,
  consent: { type: Boolean, required: true },
  createdAt: { type: Date, default: Date.now }
});

const Quote = mongoose.model('Quote', quoteSchema);

// 3. Email Transporter Setup
function createEmailTransporter() {
  const emailUser = process.env.EMAIL_USER || '';
  const emailPass = process.env.EMAIL_PASS || '';
  const smtpHost = process.env.SMTP_HOST || '';
  const smtpPort = Number(process.env.SMTP_PORT || 0);
  const smtpSecure = String(process.env.SMTP_SECURE || 'false').toLowerCase() === 'true';

  if (smtpHost && smtpPort && emailUser && emailPass) {
    return nodemailer.createTransport({
      host: smtpHost,
      port: smtpPort,
      secure: smtpSecure,
      family: 4,
      auth: { user: emailUser, pass: emailPass }
    });
  }

  return nodemailer.createTransport({
    service: 'gmail',
    family: 4,
    auth: {
      user: emailUser,
      pass: emailPass
    }
  });
}

async function getTransporterForSend() {
  const emailUser = process.env.EMAIL_USER || '';
  const emailPass = process.env.EMAIL_PASS || '';
  const smtpHost = process.env.SMTP_HOST || '';
  const smtpPort = Number(process.env.SMTP_PORT || 0);
  const smtpSecure = String(process.env.SMTP_SECURE || 'false').toLowerCase() === 'true';
  const forceIpv4 = String(process.env.SMTP_FORCE_IPV4 || 'false').toLowerCase() === 'true';

  if (smtpHost && smtpPort && emailUser && emailPass) {
    let connectHost = smtpHost;

    if (forceIpv4) {
      try {
        const ipv4List = await dns.promises.resolve4(smtpHost);
        if (ipv4List.length > 0) {
          connectHost = ipv4List[0];
          console.log(`[SMTP] Using IPv4 ${connectHost} for host ${smtpHost}`);
        }
      } catch (dnsErr) {
        console.error('[SMTP] IPv4 resolve failed, using hostname:', dnsErr.message);
      }
    }

    return nodemailer.createTransport({
      host: connectHost,
      port: smtpPort,
      secure: smtpSecure,
      auth: { user: emailUser, pass: emailPass },
      tls: { servername: smtpHost },
      family: 4
    });
  }

  return createEmailTransporter();
}

function sendEmailInBackground(mailOptions, successLog, failureLog) {
  const resendApiKey = process.env.RESEND_API_KEY || '';
  const resendFrom = process.env.RESEND_FROM || process.env.EMAIL_USER || '';

  if (resendApiKey && resendFrom) {
    fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendApiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: resendFrom,
        to: [mailOptions.to],
        subject: mailOptions.subject,
        html: mailOptions.html
      })
    })
      .then(async (response) => {
        if (!response.ok) {
          const body = await response.text();
          throw new Error(`Resend API ${response.status}: ${body}`);
        }
        console.log(`${successLog} (via Resend API)`);
      })
      .catch((mailError) => console.error(`${failureLog} (Resend)`, mailError.message));
    return;
  }

  getTransporterForSend()
    .then((transporter) => transporter.sendMail(mailOptions))
    .then(() => console.log(successLog))
    .catch((mailError) => console.error(failureLog, mailError.message));
}

// 4. API Endpoint (Yahan React se data aayega)
app.post('/api/enquiry', async (req, res) => {
  try {
    const body = req.body || {};
    const fullName = (body.fullName || body.name || '').trim();
    const email = (body.email || '').trim();
    const phone = (body.phone || '').trim();
    const country = (body.country || '').trim();
    const message = (body.message || '').trim();
    console.log('[ENQUIRY] Request received:', { fullName, email, phone, country });

    if (!fullName || !email || !message) {
      return res.status(400).json({ error: 'Please fill all mandatory fields (name, email, message).' });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }

    if (mongoose.connection.readyState !== 1) {
      console.error('Save blocked: MongoDB not connected');
      return res.status(503).json({
        error: 'Database is not connected. Restart backend and check MongoDB Atlas IP access.'
      });
    }

    const newEnquiry = new Enquiry({
      fullName,
      email,
      phone: phone || undefined,
      country: country || undefined,
      message
    });
    await newEnquiry.save();
    console.log('[ENQUIRY] Saved to MongoDB:', newEnquiry._id.toString());

    res.status(201).json({ message: 'Enquiry submitted successfully!' });

    const emailUser = process.env.EMAIL_USER || '';
    const emailConfigured = emailUser.includes('@') && !emailUser.includes('apki_real');

    if (emailConfigured && process.env.EMAIL_PASS) {
      sendEmailInBackground(
        {
          from: emailUser,
          to: process.env.EMAIL_RECEIVER || emailUser,
          subject: `New Enquiry from ${fullName}`,
          html: `
            <div style="font-family: sans-serif; padding: 20px; border: 1px solid #eee; border-radius: 10px;">
              <h2 style="color: #00684a;">New Enquiry (Greeneri Papers)</h2>
              <hr />
              <p><b>Name:</b> ${fullName}</p>
              <p><b>Email:</b> ${email}</p>
              <p><b>Phone:</b> ${phone || 'N/A'}</p>
              <p><b>Country:</b> ${country || 'N/A'}</p>
              <p><b>Message:</b> ${message}</p>
            </div>
          `
        },
        `[ENQUIRY] Email sent successfully to: ${process.env.EMAIL_RECEIVER || emailUser}`,
        'Email notification failed (enquiry saved):'
      );
    } else {
      console.log('[ENQUIRY] Email skipped: EMAIL_USER/EMAIL_PASS not configured.');
    }

  } catch (error) {
    console.error('Enquiry save failed:', error);
    res.status(500).json({ error: 'Server error, please try again.' });
  }
});

app.post('/api/quote', async (req, res) => {
  try {
    const body = req.body || {};
    const fullName = (body.fullName || '').trim();
    const companyName = (body.companyName || '').trim();
    const businessEmail = (body.businessEmail || body.email || '').trim();
    const phoneNumber = (body.phoneNumber || body.phone || '').trim();
    const productType = (body.productType || '').trim();
    const monthlyRequirement = (body.monthlyRequirement || '').trim();
    const requirementNotes = (body.requirementNotes || body.message || '').trim();
    const consent = body.consent === true;

    console.log('[QUOTE] Request received:', {
      fullName,
      businessEmail,
      phoneNumber,
      productType,
      monthlyRequirement,
      consent
    });

    if (!fullName || !businessEmail || !phoneNumber || !productType || !monthlyRequirement) {
      return res.status(400).json({
        error: 'Please fill all mandatory quote fields.'
      });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(businessEmail)) {
      return res.status(400).json({ error: 'Please enter a valid business email address.' });
    }

    if (!consent) {
      return res.status(400).json({ error: 'Please accept the consent checkbox to continue.' });
    }

    if (mongoose.connection.readyState !== 1) {
      console.error('Quote save blocked: MongoDB not connected');
      return res.status(503).json({
        error: 'Database is not connected. Restart backend and check MongoDB Atlas IP access.'
      });
    }

    const newQuote = new Quote({
      fullName,
      companyName: companyName || undefined,
      businessEmail,
      phoneNumber,
      productType,
      monthlyRequirement,
      requirementNotes: requirementNotes || undefined,
      consent
    });
    await newQuote.save();
    console.log('[QUOTE] Saved to MongoDB:', newQuote._id.toString());

    res.status(201).json({ message: 'Quote request submitted successfully!' });

    const emailUser = process.env.EMAIL_USER || '';
    const emailConfigured = emailUser.includes('@') && !emailUser.includes('apki_real');
    if (emailConfigured && process.env.EMAIL_PASS) {
      sendEmailInBackground(
        {
          from: emailUser,
          to: process.env.EMAIL_RECEIVER || emailUser,
          subject: `New Quote Request from ${fullName}`,
          html: `
            <div style="font-family: sans-serif; padding: 20px; border: 1px solid #eee; border-radius: 10px;">
              <h2 style="color: #00684a;">New Custom Quote Request</h2>
              <hr />
              <p><b>Full Name:</b> ${fullName}</p>
              <p><b>Company Name:</b> ${companyName || 'N/A'}</p>
              <p><b>Business Email:</b> ${businessEmail}</p>
              <p><b>Phone Number:</b> ${phoneNumber}</p>
              <p><b>Product Type:</b> ${productType}</p>
              <p><b>Monthly Requirement:</b> ${monthlyRequirement}</p>
              <p><b>Requirement Notes:</b> ${requirementNotes || 'N/A'}</p>
              <p><b>Consent:</b> ${consent ? 'Yes' : 'No'}</p>
            </div>
          `
        },
        `[QUOTE] Email sent successfully to: ${process.env.EMAIL_RECEIVER || emailUser}`,
        '[QUOTE] Email notification failed (quote saved):'
      );
    } else {
      console.log('[QUOTE] Email skipped: EMAIL_USER/EMAIL_PASS not configured.');
    }
  } catch (error) {
    console.error('Quote save failed:', error);
    res.status(500).json({ error: 'Server error, please try again.' });
  }
});

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});