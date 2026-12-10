import PDFDocument from 'pdfkit';

export function generateUserGuidePdfBuffer(): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ margin: 50, size: 'A4' });
      const buffers: Buffer[] = [];

      doc.on('data', (chunk: Buffer) => buffers.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(buffers)));
      doc.on('error', (err) => reject(err));

      // Header Banner
      doc.rect(0, 0, 595.28, 80).fill('#0F172A');
      doc.fillColor('#FFFFFF').fontSize(20).font('Helvetica-Bold').text('Multi-Store AI Listing Agent', 50, 25);
      doc.fontSize(10).font('Helvetica').text('Complete User Guide & Marketplace OAuth Key Generation Manual', 50, 52);

      doc.moveDown(3);

      // Section 1: Overview
      doc.fillColor('#0F172A').fontSize(14).font('Helvetica-Bold').text('1. Platform Architecture & Security Overview');
      doc.moveDown(0.5);
      doc.fillColor('#334155').fontSize(10).font('Helvetica').text(
        'The Multi-Store AI Listing Agent is a professional SaaS platform designed to syndicate catalog products across multiple e-commerce channels including Daraz Pakistan, Shopify, WooCommerce, and Custom REST APIs. All marketplace credentials and API secrets are encrypted server-side using AES-256-GCM and stored as isolated ciphertext in Firestore. Secrets are never exposed to browser code or logs.',
        { lineGap: 4 }
      );

      doc.moveDown(1.5);

      // Section 2: OAuth Guide
      doc.fillColor('#0F172A').fontSize(14).font('Helvetica-Bold').text('2. Step-by-Step OAuth Key Generation Guide');
      doc.moveDown(0.5);

      // Daraz
      doc.fillColor('#1E293B').fontSize(12).font('Helvetica-Bold').text('A. Daraz Pakistan Open Platform (OAuth & API Keys Setup)');
      doc.fontSize(10).font('Helvetica').text(
        'Kya Daraz ke liye OAuth zaroori hai? Haan, Live Mode mein products publish karne ke liye Daraz Open Platform credentials (App Key, App Secret, aur OAuth Token) zaroori hain. Agar approval pending hai, toh aap Demo Mode use kar sakte hain.\n\n' +
        'Detailed Step-by-Step Daraz Setup:\n' +
        '1. Seller Center Account: sellercenter.daraz.pk par apna seller account login karein.\n' +
        '2. Open Platform Console: open.daraz.pk par ja kar seller credentials se login karein.\n' +
        '3. Create App: Console -> App Management -> Create App par click karein. Apna App Name aur Redirect URL enter karein.\n' +
        '4. App Key & Secret Copy Karein: Daraz approval ke baad aapko App Key (Client ID) aur App Secret mil jayega.\n' +
        '5. OAuth Authorization & Token Exchange: Daraz authorization URL (https://auth.daraz.com/oauth/authorize?response_type=code&client_id=APP_KEY&redirect_uri=...) ke zariye seller authorization code hasil karein. Backend /auth/token/create endpoint HMAC-SHA256 signature ke sath Access Token aur Refresh Token generate karega.\n' +
        '6. Platform Configuration: Store Connections mein Daraz select karein, App Key aur Secret enter karein (vault automatically AES-256-GCM encryption apply karega).',
        { lineGap: 3 }
      );
      doc.moveDown(1);

      // Shopify
      doc.fillColor('#1E293B').fontSize(12).font('Helvetica-Bold').text('B. Shopify Admin API');
      doc.fontSize(10).font('Helvetica').text(
        '1. Log into your Shopify Admin dashboard (your-store.myshopify.com).\n' +
        '2. Go to Settings -> Apps and sales channels -> Develop apps.\n' +
        '3. Create a new app named "Multi-Store AI Agent".\n' +
        '4. Configure Admin API integration scopes: check read_products, write_products, read_inventory, write_inventory.\n' +
        '5. Install the app and copy your Admin API Access Token (starts with shpat_).\n' +
        '6. Paste the Access Token into Store Connections.',
        { lineGap: 3 }
      );
      doc.moveDown(1);

      // WooCommerce
      doc.fillColor('#1E293B').fontSize(12).font('Helvetica-Bold').text('C. WooCommerce REST API v3');
      doc.fontSize(10).font('Helvetica').text(
        '1. Log into your WordPress / WooCommerce WP-Admin dashboard.\n' +
        '2. Go to WooCommerce -> Settings -> Advanced -> REST API.\n' +
        '3. Click "Add Key". Set Description to "AI Listing Agent", User to Administrator, and Permissions to "Read/Write".\n' +
        '4. Click "Generate API Key".\n' +
        '5. Copy the generated Consumer Key (App Key) and Consumer Secret (App Secret).\n' +
        '6. Enter your store REST base URL (https://your-site.com/wp-json/wc/v3) and keys in Store Connections.',
        { lineGap: 3 }
      );

      doc.addPage();

      // Section 3: Connection & Demo Mode
      doc.fillColor('#0F172A').fontSize(14).font('Helvetica-Bold').text('3. Demo Mode vs. Live Production Mode');
      doc.moveDown(0.5);
      doc.fillColor('#334155').fontSize(10).font('Helvetica').text(
        '• Demo Mode: Fully simulates adapter validation, category fetching, and publishing locally without requiring live API credentials. All simulated results are clearly labeled as Demo Simulations.\n' +
        '• Live Mode: Executes secure authenticated requests using your encrypted App Keys, Secrets, and Tokens against live marketplace endpoints.',
        { lineGap: 4 }
      );

      doc.moveDown(1.5);
      doc.fillColor('#0F172A').fontSize(14).font('Helvetica-Bold').text('4. Store Disconnection & Vault Wiping');
      doc.moveDown(0.5);
      doc.fillColor('#334155').fontSize(10).font('Helvetica').text(
        'When you click "Disconnect" on any store card, the platform instantly deletes the encrypted secret payload from the server credential vault and marks the store as disconnected. Clicking the Trash icon removes the store configuration entirely.',
        { lineGap: 4 }
      );

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}
