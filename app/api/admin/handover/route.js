import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import fs from 'fs';
import path from 'path';
import { verifySessionToken } from '../../../../lib/session';
import { isDbConnected, queryDb } from '../../../../lib/db';

// ---------------------------------------------------------------------------
// Cryptographically verified Admin auth helper
// ---------------------------------------------------------------------------
async function getVerifiedSession() {
  try {
    const cookieStore = await cookies();
    const session = cookieStore.get('nirav_session');
    if (!session?.value) return null;
    return verifySessionToken(session.value);
  } catch {
    return null;
  }
}

// Lead owner IDs & SUPER_ADMIN role allowed to manage handover
const SUPER_ADMIN_IDS = ['usr-admin-01', 'usr-admin-02'];

async function requireSuperAdmin() {
  const session = await getVerifiedSession();
  if (!session) {
    return NextResponse.json({ success: false, error: 'Authentication required' }, { status: 401 });
  }
  const isSuper = session.role === 'SUPER_ADMIN' || SUPER_ADMIN_IDS.includes(session.id);
  if (!isSuper) {
    return NextResponse.json({ success: false, error: 'Super-Admin access required for team management' }, { status: 403 });
  }
  return null;
}

const DEFAULT_ADMINS = [
  { id: 'adm-001', name: 'ERA43 Lead Admin', email: 'admin@era43.com', role: 'SUPER_ADMIN', grantedDate: '2026-08-01' },
  { id: 'adm-002', name: 'Nirav Prajapati', email: 'nirav@niravcouture.com', role: 'ADMIN', grantedDate: '2026-08-01' },
  { id: 'adm-003', name: 'Store Manager', email: 'manager@era43.com', role: 'ADMIN', grantedDate: '2026-08-10' }
];

const STORE_FILE = path.join(process.cwd(), 'data', 'store.json');

async function ensureAdminTeamTable() {
  await queryDb(`
    CREATE TABLE IF NOT EXISTS admin_team (
      id VARCHAR(64) PRIMARY KEY,
      name VARCHAR(120) NOT NULL,
      email VARCHAR(180) UNIQUE NOT NULL,
      role VARCHAR(32) NOT NULL DEFAULT 'ADMIN',
      granted_date VARCHAR(20) NOT NULL
    )
  `);
  const existing = await queryDb('SELECT COUNT(*) AS cnt FROM admin_team');
  if (parseInt(existing.rows[0].cnt, 10) === 0) {
    for (const a of DEFAULT_ADMINS) {
      await queryDb(
        'INSERT INTO admin_team (id, name, email, role, granted_date) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (email) DO NOTHING',
        [a.id, a.name, a.email.toLowerCase(), a.role, a.grantedDate]
      );
    }
  }
}

async function readAdmins() {
  if (await isDbConnected()) {
    await ensureAdminTeamTable();
    const res = await queryDb('SELECT id, name, email, role, granted_date AS "grantedDate" FROM admin_team ORDER BY granted_date ASC, id ASC');
    return res.rows;
  }
  try {
    if (fs.existsSync(STORE_FILE)) {
      const store = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
      if (Array.isArray(store.adminTeam) && store.adminTeam.length > 0) return store.adminTeam;
    }
  } catch {}
  return [...DEFAULT_ADMINS];
}

async function writeLocalAdmins(list) {
  try {
    const store = fs.existsSync(STORE_FILE) ? JSON.parse(fs.readFileSync(STORE_FILE, 'utf8')) : {};
    store.adminTeam = list;
    fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2), 'utf8');
  } catch {}
}

// GET — list all admins (admin auth required)
export async function GET() {
  const session = await getVerifiedSession();
  if (!session) {
    return NextResponse.json({ success: false, error: 'Authentication required' }, { status: 401 });
  }
  if (session.role !== 'ADMIN' && session.role !== 'SUPER_ADMIN' && !SUPER_ADMIN_IDS.includes(session.id)) {
    return NextResponse.json({ success: false, error: 'Admin authorization required' }, { status: 403 });
  }
  const admins = await readAdmins();
  return NextResponse.json({ success: true, data: admins });
}

// POST — grant admin access (super-admin only)
export async function POST(request) {
  const authError = await requireSuperAdmin();
  if (authError) return authError;

  try {
    const body = await request.json();
    if (!body.email || !String(body.email).includes('@')) {
      return NextResponse.json({ success: false, error: 'Valid user email is required for Admin handover' }, { status: 400 });
    }

    const cleanEmail = String(body.email).toLowerCase().trim();
    const admins = await readAdmins();
    const existing = admins.find(a => a.email.toLowerCase() === cleanEmail);
    if (existing) {
      return NextResponse.json({ success: false, error: 'User is already an active Admin' }, { status: 400 });
    }

    const newAdmin = {
      id: `adm-${Date.now()}`,
      name: (body.name || cleanEmail.split('@')[0]).trim(),
      email: cleanEmail,
      role: body.isSuperAdmin ? 'SUPER_ADMIN' : 'ADMIN',
      grantedDate: new Date().toISOString().split('T')[0]
    };

    if (await isDbConnected()) {
      await queryDb(
        'INSERT INTO admin_team (id, name, email, role, granted_date) VALUES ($1, $2, $3, $4, $5)',
        [newAdmin.id, newAdmin.name, newAdmin.email, newAdmin.role, newAdmin.grantedDate]
      );
    } else {
      admins.push(newAdmin);
      await writeLocalAdmins(admins);
    }

    return NextResponse.json({
      success: true,
      message: `Admin access granted to ${cleanEmail} successfully!`,
      data: newAdmin
    });
  } catch (err) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}

// DELETE — revoke admin access (super-admin only)
export async function DELETE(request) {
  const authError = await requireSuperAdmin();
  if (authError) return authError;

  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');
    if (!id) {
      return NextResponse.json({ success: false, error: 'Admin ID required' }, { status: 400 });
    }

    if (await isDbConnected()) {
      await ensureAdminTeamTable();
      const res = await queryDb('DELETE FROM admin_team WHERE id = $1 RETURNING id', [id]);
      if (res.rows.length === 0) {
        return NextResponse.json({ success: false, error: 'Admin not found' }, { status: 404 });
      }
    } else {
      const admins = await readAdmins();
      const filtered = admins.filter(a => a.id !== id);
      if (filtered.length === admins.length) {
        return NextResponse.json({ success: false, error: 'Admin not found' }, { status: 404 });
      }
      await writeLocalAdmins(filtered);
    }

    return NextResponse.json({ success: true, message: 'Admin access revoked successfully' });
  } catch (err) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
