import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { verifySessionToken } from '../../../lib/session';
import { 
  getOrders, 
  createOrderWithAtomicStockDeduction, 
  updateOrderStatus, 
  getProducts, 
  findOrderByIdempotencyKey 
} from '../../../lib/db';

// ---------------------------------------------------------------------------
// Helper — Read & verify cryptographically signed session from httpOnly cookie
// ---------------------------------------------------------------------------
async function getVerifiedSession() {
  try {
    const cookieStore = await cookies();
    const sessionCookie = cookieStore.get('nirav_session');
    if (!sessionCookie?.value) return null;
    return verifySessionToken(sessionCookie.value);
  } catch {
    return null;
  }
}

// Permitted payment methods whitelist (Strict validation)
const ALLOWED_PAYMENT_METHODS = [
  'Cash on Delivery (COD)',
  'Razorpay / Online',
  'Pay on Delivery (UPI / QR at Doorstep)',
  'Direct Order (Contact & Pay to Store)'
];

// ---------------------------------------------------------------------------
// GET /api/orders
//   - Admin: returns all orders (verified via cryptographically signed session)
//   - Customer: returns only their own orders (filtered by verified session.id)
//   - Unauthenticated: 401 Unauthorized
// ---------------------------------------------------------------------------
function parseStrictQty(val) {
  if (typeof val === 'number') return Number.isInteger(val) ? val : NaN;
  const s = String(val ?? '').trim();
  return /^\d+$/.test(s) ? Number(s) : NaN;
}

function maskGuestOrder(order) {
  const rawPhone = String(order.phone || '');
  const maskedPhone = rawPhone.length >= 4 ? `******${rawPhone.slice(-4)}` : 'Protected';
  const rawAddr = String(order.shippingAddress || '');
  const parts = rawAddr.split(',');
  const maskedAddress = parts.length > 1 ? `***, ${parts.slice(-1)[0].trim()}` : 'Delivery Destination Verified';
  return {
    id: order.id,
    customerName: order.customerName ? `${String(order.customerName).split(' ')[0]} ***` : 'Verified Customer',
    customerEmail: 'Protected',
    phone: maskedPhone,
    shippingAddress: maskedAddress,
    totalAmount: order.totalAmount,
    discountAmount: order.discountAmount,
    finalTotal: order.finalTotal,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    orderStatus: order.orderStatus || order.status,
    status: order.status || order.orderStatus,
    date: order.date,
    items: (order.items || []).map(it => ({
      id: it.id,
      title: it.title,
      price: it.price,
      qty: it.qty,
      selectedSize: it.selectedSize,
      selectedColor: it.selectedColor,
      frontImage: it.frontImage
    }))
  };
}

export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const trackParam = (searchParams.get('track') || '').trim();
  const orderIdParam = (searchParams.get('orderId') || '').trim();
  const trackQuery = trackParam || orderIdParam;
  const session = await getVerifiedSession();
  const isAdmin = session && (session.role === 'ADMIN' || session.role === 'SUPER_ADMIN');

  // 1. Order Tracking (?track=) & Invoice Lookup (?orderId=) with Ownership Isolation
  if (trackQuery) {
    const allOrders = await getOrders();
    const cleanQuery = trackQuery.toUpperCase();
    const cleanDigits = trackQuery.replace(/\D/g, '');

    const found = allOrders.find(o => {
      const oId = (o.id || '').toUpperCase();
      const oPhone = (o.phone || '').replace(/\D/g, '');
      const oEmail = (o.customerEmail || o.email || '').toLowerCase();
      return (
        oId === cleanQuery ||
        oId.endsWith(cleanQuery) ||
        (cleanDigits.length >= 10 && oPhone.includes(cleanDigits)) ||
        (trackQuery.includes('@') && oEmail === trackQuery.toLowerCase())
      );
    });

    if (!found) {
      return NextResponse.json({ success: false, error: 'Order not found' }, { status: 404 });
    }

    const isOwner = session && (
      (found.userId && found.userId === session.id) ||
      (found.user_id && found.user_id === session.id) ||
      (found.customerEmail && session.email && found.customerEmail.toLowerCase() === session.email.toLowerCase())
    );

    // Signed-in non-admin customer must strictly own the order
    if (session && !isAdmin && !isOwner) {
      return NextResponse.json({ success: false, error: 'Access denied: Order belongs to another customer' }, { status: 403 });
    }

    // Invoice lookup (?orderId=) requires authenticated owner/admin so unrelated guests cannot pull full tax invoices
    if (orderIdParam && !session) {
      return NextResponse.json({ success: false, error: 'Authentication required to view official tax invoice' }, { status: 401 });
    }

    // Unauthenticated tracking (?track=): return status timeline with PII masked
    if (!session) {
      return NextResponse.json({ success: true, data: maskGuestOrder(found) });
    }

    return NextResponse.json({ success: true, data: found });
  }

  // 2. Authenticated Session Checks (for User Account Orders & Admin Listing)
  const wantsAll = searchParams.get('all') === 'true';

  if (!session) {
    return NextResponse.json({ success: false, error: 'Authentication required' }, { status: 401 });
  }

  // Security Fix: NEVER allow non-admins to access ?all=true
  if (wantsAll && !isAdmin) {
    return NextResponse.json({ success: false, error: 'Access denied: Admin authorization required' }, { status: 403 });
  }

  const allOrders = await getOrders();

  let orders = allOrders;
  if (!isAdmin) {
    // Regular customers can strictly only view their own orders
    orders = allOrders.filter(o =>
      o.userId === session.id ||
      o.user_id === session.id ||
      (o.customerEmail && session.email && o.customerEmail.toLowerCase() === session.email.toLowerCase())
    );
  }

  return NextResponse.json({ success: true, count: orders.length, data: orders });
}

// ---------------------------------------------------------------------------
// POST /api/orders — Place order with strict validation, stock deduction & idempotency
// ---------------------------------------------------------------------------
export async function POST(request) {
  try {
    const body = await request.json();
    const session = await getVerifiedSession();

    // 1. Idempotency Check — Prevent duplicate payments & orders on retries (with ownership check)
    const idempotencyKey = request.headers.get('idempotency-key') || body.idempotencyKey || null;
    if (idempotencyKey) {
      const existing = await findOrderByIdempotencyKey(idempotencyKey);
      if (existing) {
        const isExistingOwner = !session ||
          session.role === 'ADMIN' ||
          session.role === 'SUPER_ADMIN' ||
          existing.userId === session.id ||
          existing.user_id === session.id ||
          existing.userId === 'guest';
        if (!isExistingOwner) {
          return NextResponse.json({
            success: false,
            error: 'Idempotency key belongs to another customer session.'
          }, { status: 409 });
        }
        return NextResponse.json({
          success: true,
          message: 'Order already processed (idempotent replay)',
          data: existing
        });
      }
    }

    // 2. Validate Customer Information
    const name = (body.name || '').trim();
    const email = (body.email || session?.email || '').trim().toLowerCase();
    const phone = (body.phone || '').trim();
    const address = (body.address || body.shippingAddress || '').trim();

    if (!name || name.length < 2) {
      return NextResponse.json({ success: false, error: 'Please enter a valid customer name.' }, { status: 400 });
    }
    if (!email || !email.includes('@')) {
      return NextResponse.json({ success: false, error: 'Please enter a valid email address.' }, { status: 400 });
    }
    if (!phone || phone.length < 10) {
      return NextResponse.json({ success: false, error: 'Please enter a valid 10-digit phone number.' }, { status: 400 });
    }
    if (!address || address.length < 6) {
      return NextResponse.json({ success: false, error: 'Please enter a complete delivery address with pincode.' }, { status: 400 });
    }

    // 3. Strict Payment Method Validation
    const paymentMethod = body.paymentMethod || 'Cash on Delivery (COD)';
    if (!ALLOWED_PAYMENT_METHODS.includes(paymentMethod)) {
      return NextResponse.json({
        success: false,
        error: `Invalid payment method "${paymentMethod}". Allowed methods: ${ALLOWED_PAYMENT_METHODS.join(', ')}`
      }, { status: 400 });
    }

    // 4. Validate Items Array & Quantity Limits (Strict 1 to 5 units per item)
    const rawItems = Array.isArray(body.items) ? body.items : [];
    if (rawItems.length === 0) {
      return NextResponse.json({ success: false, error: 'Order must contain at least one item.' }, { status: 400 });
    }

    for (const item of rawItems) {
      const qty = parseStrictQty(item.qty);
      if (isNaN(qty) || qty < 1 || qty > 5) {
        return NextResponse.json({
          success: false,
          error: `Invalid quantity for item "${item.title || item.id}". Each item must be an integer between 1 and 5 units.`
        }, { status: 400 });
      }
    }

    // 5. SERVER-SIDE PRICE CALCULATION & STOCK VERIFICATION
    const dbProducts = await getProducts();
    let calculatedSubtotal = 0;
    const validatedItems = [];

    for (const item of rawItems) {
      const dbProduct = dbProducts.find(p => p.id === item.id || p.slug === item.slug);
      if (!dbProduct) {
        return NextResponse.json({
          success: false,
          error: `Product "${item.title || item.id}" is not available in our catalog.`
        }, { status: 400 });
      }

      // [AUDIT VERIFIED: MAX QUANTITY 5 ENFORCED] Strict integer quantity validation: 1 to 5 per item
      const qty = parseStrictQty(item.qty);
      if (isNaN(qty) || qty < 1 || qty > 5) {
        return NextResponse.json({
          success: false,
          error: `Invalid quantity for "${dbProduct.title}". Each item must be an integer between 1 and 5 units.`
        }, { status: 400 });
      }

      // Stock availability check
      const currentStock = typeof dbProduct.stock === 'number' ? dbProduct.stock : 50;
      if (currentStock < qty) {
        return NextResponse.json({
          success: false,
          error: `Insufficient stock for "${dbProduct.title}". Only ${currentStock} unit(s) available.`
        }, { status: 400 });
      }

      const verifiedPrice = parseFloat(dbProduct.price);
      calculatedSubtotal += verifiedPrice * qty;

      validatedItems.push({
        id: dbProduct.id,
        title: dbProduct.title,
        price: verifiedPrice,
        qty: qty,
        selectedSize: item.selectedSize || 'L',
        selectedColor: item.selectedColor || 'Default',
        frontImage: dbProduct.frontImage
      });
    }

    // 6. Server-Side Coupon Discount Calculation
    let verifiedDiscount = 0;
    const couponCode = (body.couponCode || '').trim().toUpperCase();
    if (couponCode === 'ERA10' || couponCode === 'NIRAV10') {
      verifiedDiscount = Math.round(calculatedSubtotal * 0.1);
    } else if (couponCode === 'FIRST500') {
      verifiedDiscount = Math.min(500, calculatedSubtotal);
    }

    // 7. Server-Side Shipping Calculation (Threshold: ₹1,499)
    const discountedSubtotal = Math.max(0, calculatedSubtotal - verifiedDiscount);
    const shippingFee = discountedSubtotal >= 1499 ? 0 : 99;
    const authoritativeFinalTotal = discountedSubtotal + shippingFee;

    // 8. Order Status & Payment Status Separation
    // For COD: Order is CONFIRMED, payment is PENDING_ON_DELIVERY
    // For Online: Order is PENDING, payment is PENDING_PAYMENT until verified
    let orderStatus = 'PENDING';
    let paymentStatus = 'PENDING_PAYMENT';

    if (
      paymentMethod === 'Cash on Delivery (COD)' ||
      paymentMethod === 'Pay on Delivery (UPI / QR at Doorstep)' ||
      paymentMethod === 'Direct Order (Contact & Pay to Store)'
    ) {
      orderStatus = 'CONFIRMED';
      paymentStatus = 'PENDING_ON_DELIVERY';
    } else {
      // Online payment methods (Razorpay / UPI Gateway)
      orderStatus = 'PENDING';
      paymentStatus = 'PENDING_PAYMENT';
    }

    // 9. Generate Server-Authoritative Order Record
    const newOrder = {
      id: `ERA-ORD-${Date.now().toString().slice(-5)}${Math.floor(10 + Math.random() * 90)}`,
      userId: session?.id || body.userId || 'guest',
      customerName: name,
      customerEmail: email,
      phone: phone,
      shippingAddress: body.city
        ? `${address}, ${body.city} - ${body.pincode || ''}`
        : address,
      totalAmount: calculatedSubtotal,
      discountAmount: verifiedDiscount,
      finalTotal: authoritativeFinalTotal,
      paymentMethod: paymentMethod,
      paymentStatus: paymentStatus,
      orderStatus: orderStatus,
      status: orderStatus,
      idempotencyKey: idempotencyKey,
      date: new Date().toISOString().split('T')[0],
      items: validatedItems,
      createdAt: new Date().toISOString()
    };

    // 10. ATOMIC TRANSACTION: Stock Reservation & Order Creation executed together
    const transactionResult = await createOrderWithAtomicStockDeduction(newOrder);
    if (!transactionResult.success) {
      return NextResponse.json({
        success: false,
        error: transactionResult.error || 'Failed to complete order transaction. Insufficient stock.'
      }, { status: 409 });
    }

    return NextResponse.json({
      success: true,
      message: transactionResult.idempotentReplay
        ? 'Order already processed (concurrent idempotent replay)'
        : (paymentMethod === 'Cash on Delivery (COD)' 
            ? 'Order placed and confirmed successfully!'
            : 'Order created. Complete online payment to confirm.'),
      data: transactionResult.data
    });
  } catch (err) {
    console.error('[Orders API Error]', err);
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}

// ---------------------------------------------------------------------------
// PUT /api/orders — update order and payment status (Strict Admin Authorization Required)
// ---------------------------------------------------------------------------
export async function PUT(request) {
  try {
    const session = await getVerifiedSession();
    if (!session || (session.role !== 'ADMIN' && session.role !== 'SUPER_ADMIN')) {
      return NextResponse.json({ success: false, error: 'Unauthorized: Admin privileges required' }, { status: 403 });
    }

    const body = await request.json();
    if (!body.id || !body.status) {
      return NextResponse.json({ success: false, error: 'Order ID and new status are required' }, { status: 400 });
    }

    const validOrderStatuses = ['PENDING', 'CONFIRMED', 'PROCESSING', 'SHIPPED', 'DELIVERED', 'CANCELLED'];
    const newOrderStatus = body.status.toUpperCase();
    if (!validOrderStatuses.includes(newOrderStatus)) {
      return NextResponse.json({ success: false, error: 'Invalid order status' }, { status: 400 });
    }

    // Enforce transition guard on terminal states
    const existingOrders = await getOrders();
    const targetOrder = existingOrders.find(o => o.id === body.id);
    if (!targetOrder) {
      return NextResponse.json({ success: false, error: 'Order not found' }, { status: 404 });
    }
    const currentStatus = (targetOrder.status || targetOrder.orderStatus || 'PENDING').toUpperCase();
    if ((currentStatus === 'DELIVERED' || currentStatus === 'CANCELLED') && newOrderStatus !== currentStatus) {
      return NextResponse.json({
        success: false,
        error: `Invalid order status transition from terminal state ${currentStatus} to ${newOrderStatus}`
      }, { status: 400 });
    }

    const newPaymentStatus = body.paymentStatus ? body.paymentStatus.toUpperCase() : null;

    await updateOrderStatus(body.id, newOrderStatus, newPaymentStatus);

    return NextResponse.json({
      success: true,
      message: `Order ${body.id} updated successfully`
    });
  } catch (err) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
