/**
 * ADMIN USERS API ROUTE — /api/admin/users
 * Secure endpoint for listing, creating, updating, and deleting RBAC users.
 * Uses SUPABASE_SERVICE_ROLE_KEY — never exposed to the client.
 * Auth guard: Only callable by authenticated users with rol = 'ADMIN'.
 * Automatically syncs GESTORA users with the `gestoras` table.
 */
import { NextRequest, NextResponse } from 'next/server';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseUrl, getSupabaseServiceKey } from '@/lib/supabase-config';

const VALID_ROLES = ['ADMIN', 'GESTORA', 'ESPECTADOR', 'SIN_ACCESO'] as const;
type ValidRole = (typeof VALID_ROLES)[number];

// ── Server-side Admin Client (Service Role) ───────────────────────────────────
function getAdminClient() {
    const url = getSupabaseUrl();
    const serviceKey = getSupabaseServiceKey();
    if (!serviceKey) {
        throw new Error('SUPABASE_SERVICE_ROLE_KEY no está configurada en el servidor.');
    }
    return createClient(url, serviceKey, {
        auth: { persistSession: false, autoRefreshToken: false },
    });
}

function formatErrorMessage(err: unknown, fallback = 'Error interno del servidor.'): string {
    if (!err) return fallback;
    if (typeof err === 'string') return err || fallback;
    if (err instanceof Error) return err.message || fallback;
    if (typeof err === 'object') {
        const obj = err as Record<string, unknown>;
        const msg = obj.message || obj.error_description || obj.error || obj.details;
        if (typeof msg === 'string' && msg.trim()) return msg;
    }
    return fallback;
}

// ── Sync perfiles <-> gestoras table ─────────────────────────────────────────
async function syncGestoraRecord(
    supabase: SupabaseClient,
    params: { userId: string; email: string; nombre_completo?: string | null; rol: ValidRole }
) {
    const normalizedEmail = params.email.toLowerCase().trim();
    const displayName = params.nombre_completo?.trim() || normalizedEmail.split('@')[0];

    try {
        const { data: existingByAuth } = await supabase
            .from('gestoras')
            .select('id, email')
            .eq('auth_user_id', params.userId)
            .maybeSingle();

        const { data: existingByEmail } = existingByAuth
            ? { data: existingByAuth }
            : await supabase
                  .from('gestoras')
                  .select('id, email')
                  .eq('email', normalizedEmail)
                  .maybeSingle();

        if (params.rol === 'GESTORA') {
            if (existingByEmail) {
                await supabase
                    .from('gestoras')
                    .update({
                        auth_user_id: params.userId,
                        name: displayName,
                        email: normalizedEmail,
                        status: 'active',
                    })
                    .eq('id', existingByEmail.id);
            } else {
                await supabase.from('gestoras').insert({
                    auth_user_id: params.userId,
                    email: normalizedEmail,
                    name: displayName,
                    status: 'active',
                });
            }
        } else if (existingByEmail) {
            // Deactivate instead of deleting to preserve historical ticket/client FKs
            await supabase
                .from('gestoras')
                .update({ status: 'inactive' })
                .eq('id', existingByEmail.id);
        }
    } catch (syncErr) {
        console.warn('[RBAC] syncGestoraRecord warning:', formatErrorMessage(syncErr));
    }
}

// ── Auth Guard: Verify caller is an authenticated ADMIN ───────────────────────
async function verifyAdmin(req: NextRequest): Promise<{ authorized: boolean; message?: string; userEmail?: string; userId?: string }> {
    const authHeader = req.headers.get('authorization');
    const supabase = getAdminClient();

    // Method 1: Token Bearer (Supabase Auth session)
    if (authHeader?.startsWith('Bearer ')) {
        const token = authHeader.split(' ')[1];
        const { data: { user }, error } = await supabase.auth.getUser(token);
        if (error || !user) {
            return { authorized: false, message: 'No autorizado: sesión inválida.' };
        }
        const { data: perfil } = await supabase
            .from('perfiles')
            .select('id, rol, email')
            .eq('id', user.id)
            .maybeSingle();
        if (!perfil || perfil.rol !== 'ADMIN') {
            return { authorized: false, message: 'Prohibido: se requiere rol ADMIN.' };
        }
        return { authorized: true, userEmail: (perfil.email || user.email || '').toLowerCase(), userId: perfil.id };
    }

    // Method 2: Cookies (Azure AD login - no Supabase session)
    const cookies = req.cookies.getAll();
    const userRoleCookie = cookies.find(c => c.name === 'userRole');
    const userEmailCookie = cookies.find(c => c.name === 'userEmail');
    const authStatusCookie = cookies.find(c => c.name === 'auth_status');

    if (
        userRoleCookie?.value?.toLowerCase() === 'admin' &&
        userEmailCookie?.value &&
        authStatusCookie?.value === 'azure_logged_in'
    ) {
        let decodedEmail = userEmailCookie.value;
        try {
            decodedEmail = decodeURIComponent(decodedEmail);
        } catch {
            // keep raw value
        }
        const normalizedEmail = decodedEmail.toLowerCase().trim();

        const { data: perfil } = await supabase
            .from('perfiles')
            .select('id, rol, email')
            .eq('email', normalizedEmail)
            .maybeSingle();

        if (perfil?.rol === 'ADMIN') {
            return { authorized: true, userEmail: normalizedEmail, userId: perfil.id };
        }
    }

    return { authorized: false, message: 'No autorizado: sesión de administrador requerida.' };
}

// ── GET /api/admin/users → Bypasses RLS to return all users ───────────────────
export async function GET(req: NextRequest) {
    try {
        const auth = await verifyAdmin(req);
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.message }, { status: 403 });
        }

        const supabase = getAdminClient();
        const { data, error } = await supabase
            .from('perfiles')
            .select('*')
            .order('created_at', { ascending: false });

        if (error) throw error;

        return NextResponse.json({ success: true, perfiles: data || [] });
    } catch (err: unknown) {
        const msg = formatErrorMessage(err);
        console.error('[ADMIN USERS API] GET Error:', msg);
        return NextResponse.json({ error: msg }, { status: 500 });
    }
}

// ── POST /api/admin/users → Create/Register new RBAC user ────────────────────
export async function POST(req: NextRequest) {
    try {
        const auth = await verifyAdmin(req);
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.message }, { status: 403 });
        }

        const body = await req.json();
        const rawEmail = typeof body?.email === 'string' ? body.email : '';
        const normalizedEmail = rawEmail.toLowerCase().trim();
        const nombreCompleto = typeof body?.nombre_completo === 'string' ? body.nombre_completo.trim() || null : null;
        const rol: ValidRole = VALID_ROLES.includes(body?.rol) ? body.rol : 'SIN_ACCESO';
        const sendEmailInvite = Boolean(body?.sendEmailInvite);

        if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
            return NextResponse.json({ error: 'Email corporativo inválido.' }, { status: 400 });
        }

        const supabase = getAdminClient();

        // Check if user already exists in perfiles
        const { data: existingPerfil, error: checkError } = await supabase
            .from('perfiles')
            .select('id, email, rol')
            .eq('email', normalizedEmail)
            .maybeSingle();

        if (checkError) throw checkError;

        if (existingPerfil) {
            return NextResponse.json(
                { error: `El usuario ${normalizedEmail} ya existe en el sistema (rol: ${existingPerfil.rol}).` },
                { status: 409 }
            );
        }

        // Create or find user in auth.users (required by perfiles_id_fkey FK)
        let newUserId: string | null = null;
        let emailSent = false;

        if (sendEmailInvite) {
            try {
                const { data: inviteData, error: inviteError } = await supabase.auth.admin.inviteUserByEmail(
                    normalizedEmail,
                    { data: { nombre_completo: nombreCompleto, rol } }
                );
                if (!inviteError && inviteData?.user?.id) {
                    newUserId = inviteData.user.id;
                    emailSent = true;
                } else if (inviteError) {
                    console.warn('[RBAC] inviteUserByEmail fallback to createUser:', formatErrorMessage(inviteError));
                }
            } catch (inviteEx) {
                console.warn('[RBAC] inviteUserByEmail exception, falling back to createUser:', formatErrorMessage(inviteEx));
            }
        }

        if (!newUserId) {
            const { data: createdAuth, error: createAuthError } = await supabase.auth.admin.createUser({
                email: normalizedEmail,
                email_confirm: true,
                user_metadata: { nombre_completo: nombreCompleto, rol },
            });

            if (!createAuthError && createdAuth?.user?.id) {
                newUserId = createdAuth.user.id;
            } else {
                const errMsg = formatErrorMessage(createAuthError, '');
                // If user already exists in auth.users (e.g. from an earlier partial attempt), find their ID
                if (errMsg.toLowerCase().includes('already') || errMsg.toLowerCase().includes('registered') || errMsg.toLowerCase().includes('exists')) {
                    const { data: listData } = await supabase.auth.admin.listUsers({ page: 1, perPage: 1000 });
                    const existingAuthUser = listData?.users?.find(
                        (u) => u.email?.toLowerCase().trim() === normalizedEmail
                    );
                    if (existingAuthUser?.id) {
                        newUserId = existingAuthUser.id;
                    }
                }
                if (!newUserId) {
                    throw new Error(errMsg || 'No se pudo crear el usuario en Auth.');
                }
            }
        }

        const { data: insertedPerfil, error: insertError } = await supabase
            .from('perfiles')
            .upsert(
                {
                    id: newUserId,
                    email: normalizedEmail,
                    nombre_completo: nombreCompleto,
                    rol,
                },
                { onConflict: 'id' }
            )
            .select()
            .single();

        if (insertError) throw insertError;

        // Sync with gestoras table if role is GESTORA
        await syncGestoraRecord(supabase, {
            userId: insertedPerfil.id,
            email: normalizedEmail,
            nombre_completo: nombreCompleto,
            rol,
        });

        return NextResponse.json({
            success: true,
            emailSent,
            profile: insertedPerfil,
            message: emailSent
                ? `Usuario creado e invitación enviada a ${normalizedEmail}.`
                : `Usuario ${normalizedEmail} creado y habilitado para ingresar con Microsoft Azure AD.`,
        });
    } catch (err: unknown) {
        const msg = formatErrorMessage(err);
        console.error('[ADMIN USERS API] POST Error:', msg);
        return NextResponse.json({ error: msg }, { status: 500 });
    }
}

// ── PATCH /api/admin/users → Update user role (and optional name) ──────────────
export async function PATCH(req: NextRequest) {
    try {
        const auth = await verifyAdmin(req);
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.message }, { status: 403 });
        }

        const body = await req.json();
        const { userId, newRole, nombre_completo } = body || {};

        if (!userId || !newRole) {
            return NextResponse.json({ error: 'userId y newRole son requeridos.' }, { status: 400 });
        }

        if (!VALID_ROLES.includes(newRole)) {
            return NextResponse.json({ error: `Rol inválido: ${newRole}` }, { status: 400 });
        }

        const supabase = getAdminClient();

        const { data: targetPerfil } = await supabase
            .from('perfiles')
            .select('id, email, rol, nombre_completo')
            .eq('id', userId)
            .maybeSingle();

        if (!targetPerfil) {
            return NextResponse.json({ error: 'Usuario no encontrado.' }, { status: 404 });
        }

        if (
            auth.userEmail &&
            targetPerfil.email?.toLowerCase() === auth.userEmail &&
            newRole !== 'ADMIN'
        ) {
            return NextResponse.json(
                { error: 'No puedes quitarte el rol de Administrador a ti mismo.' },
                { status: 400 }
            );
        }

        const updates: Record<string, unknown> = { rol: newRole };
        if (typeof nombre_completo === 'string') {
            updates.nombre_completo = nombre_completo.trim() || null;
        }

        const { data, error } = await supabase
            .from('perfiles')
            .update(updates)
            .eq('id', userId)
            .select()
            .single();

        if (error) throw error;

        await syncGestoraRecord(supabase, {
            userId: data.id,
            email: data.email,
            nombre_completo: data.nombre_completo,
            rol: newRole,
        });

        return NextResponse.json({ success: true, profile: data });
    } catch (err: unknown) {
        const msg = formatErrorMessage(err);
        console.error('[ADMIN USERS API] PATCH Error:', msg);
        return NextResponse.json({ error: msg }, { status: 500 });
    }
}

// ── DELETE /api/admin/users → Remove user by userId ──────────────────────────
export async function DELETE(req: NextRequest) {
    try {
        const auth = await verifyAdmin(req);
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.message }, { status: 403 });
        }

        const body = await req.json();
        const { userId } = body || {};

        if (!userId) {
            return NextResponse.json({ error: 'userId es requerido.' }, { status: 400 });
        }

        const supabase = getAdminClient();

        const { data: targetPerfil } = await supabase
            .from('perfiles')
            .select('id, email, rol')
            .eq('id', userId)
            .maybeSingle();

        if (!targetPerfil) {
            return NextResponse.json({ error: 'Usuario no encontrado.' }, { status: 404 });
        }

        if (auth.userEmail && targetPerfil.email?.toLowerCase() === auth.userEmail) {
            return NextResponse.json(
                { error: 'No puedes eliminar tu propio usuario administrador.' },
                { status: 400 }
            );
        }

        // Deactivate any linked gestoras record before removing perfil
        if (targetPerfil.rol === 'GESTORA') {
            await syncGestoraRecord(supabase, {
                userId: targetPerfil.id,
                email: targetPerfil.email,
                rol: 'SIN_ACCESO',
            });
        }

        const { error: perfilError } = await supabase
            .from('perfiles')
            .delete()
            .eq('id', userId);

        if (perfilError) throw perfilError;

        // Best-effort delete from auth.users (may not exist for Azure AD users)
        try {
            const { error: authError } = await supabase.auth.admin.deleteUser(userId);
            if (authError) {
                console.warn('[RBAC] Delete auth.users skipped/warning:', formatErrorMessage(authError));
            }
        } catch {
            // ignore if not in auth.users
        }

        return NextResponse.json({ success: true, message: 'Usuario eliminado correctamente.' });
    } catch (err: unknown) {
        const msg = formatErrorMessage(err);
        console.error('[ADMIN USERS API] DELETE Error:', msg);
        return NextResponse.json({ error: msg }, { status: 500 });
    }
}
