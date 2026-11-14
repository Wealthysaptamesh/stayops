import { NextResponse, type NextRequest } from 'next/server';

const recipient = 'hotelcitycrownnsk@gmail.com';

/** Prepare an enquiry for the guest to send from their email app. No guest data is stored here. */
export async function POST(request: NextRequest) {
  if (request.headers.get('x-site-address') !== 'book.stayops.co.in/citycrown') {
    return NextResponse.json({ ok: false, error: 'Not found' }, { status: 404 });
  }
  const raw = await request.text();
  if (raw.length > 8000) return NextResponse.json({ ok: false, error: 'Enquiry is too long.' }, { status: 413 });

  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid enquiry.' }, { status: 400 });
  }
  const field = (name: string) => String(body[name] ?? '').trim().slice(0, 1000);
  const name = field('name');
  const email = field('email');
  const phone = field('phone');
  const type = body.inquiryType === 'query' ? 'General Query' : 'Stay / Booking Enquiry';
  const checkIn = field('checkIn');
  const checkOut = field('checkOut');
  const notes = field('notes');
  if (!name || (!email && !phone) || (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) ||
      (type !== 'General Query' && (!checkIn || !checkOut || checkOut < checkIn)) ||
      (type === 'General Query' && !notes)) {
    return NextResponse.json({ ok: false, error: 'Please check your name, contact details, dates and message.' }, { status: 400 });
  }
  const summary = [
    `Hotel City Crown — ${type}`,
    `Guest: ${name}`,
    email && `Email: ${email}`,
    phone && `Phone: ${phone}`,
    `Room: ${field('categoryLabel')}`,
    `Dates: ${checkIn || 'Flexible'}${checkOut ? ` to ${checkOut}` : ''}`,
    `Guests: ${field('guests')}`,
    notes && `Notes: ${notes}`,
  ].filter(Boolean).join('\n');
  const mailtoUrl = `mailto:${recipient}?subject=${encodeURIComponent(`Hotel City Crown — ${type} (${name})`)}&body=${encodeURIComponent(summary)}`;
  return NextResponse.json({ ok: true, referenceId: 'READY', emailDispatched: false, pmsForwarded: false, mailtoUrl, targetEmail: recipient }, { headers: { 'Cache-Control': 'no-store' } });
}
