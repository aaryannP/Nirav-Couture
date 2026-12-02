import { NextResponse } from 'next/server';
import { isDbConnected, queryDb } from '../../../lib/db';
import fs from 'fs';
import path from 'path';

export async function POST(request) {
  try {
    const body = await request.json();
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const phone = String(body.phone || '').trim();
    const orderId = String(body.orderId || '').trim();
    const subject = String(body.subject || 'Order Inquiry').trim();
    const message = String(body.message || '').trim();

    if (!name || !email || !email.includes('@') || !message) {
      return NextResponse.json({
        success: false,
        error: 'Valid name, email, and message are required.'
      }, { status: 400 });
    }

    const inquiry = {
      id: `INQ-${Date.now()}`,
      name,
      email,
      phone,
      orderId,
      subject,
      message,
      createdAt: new Date().toISOString()
    };

    if (await isDbConnected()) {
      await queryDb(`
        CREATE TABLE IF NOT EXISTS contact_inquiries (
          id VARCHAR(64) PRIMARY KEY,
          name VARCHAR(120) NOT NULL,
          email VARCHAR(180) NOT NULL,
          phone VARCHAR(40),
          order_id VARCHAR(64),
          subject VARCHAR(120),
          message TEXT NOT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);
      await queryDb(
        'INSERT INTO contact_inquiries (id, name, email, phone, order_id, subject, message) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [inquiry.id, inquiry.name, inquiry.email, inquiry.phone, inquiry.orderId, inquiry.subject, inquiry.message]
      );
    } else {
      const storeFile = path.join(process.cwd(), 'data', 'store.json');
      try {
        const store = fs.existsSync(storeFile) ? JSON.parse(fs.readFileSync(storeFile, 'utf8')) : {};
        store.inquiries = [inquiry, ...(store.inquiries || [])];
        fs.writeFileSync(storeFile, JSON.stringify(store, null, 2), 'utf8');
      } catch {}
    }

    return NextResponse.json({
      success: true,
      message: 'Your inquiry has been submitted to ERA43 support.',
      inquiryId: inquiry.id
    });
  } catch (err) {
    return NextResponse.json({ success: false, error: 'Failed to submit inquiry.' }, { status: 500 });
  }
}
