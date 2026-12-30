/**
 * GESTORA HANDOVER / TRANSFER API — /api/admin/users/transfer
 * Transfers all routing assignments (clients, zones, branches, branch_assignments)
 * and optionally active tickets from an outgoing gestora to a replacement gestora.
 * Optionally deactivates the outgoing gestora in `perfiles` and `gestoras`.
 */
import { NextRequest, NextResponse } from 'next/server';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseUrl, getSupabaseServiceKey } from '@/lib/supabase-config';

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

async function verifyAdmin(req: NextRequest): Promise<{ authorized: boolean; message?: string }> {
    const authHeader = req.headers.get('authorization');
    const supabase = getAdminClient();

    if (authHeader?.startsWith('Bearer ')) {
        const token = authHeader.split(' ')[1];
        const { data: { user }, error } = await supabase.auth.getUser(token);
        if (error || !user) return { authorized: false, message: 'No autorizado.' };
        const { data: perfil } = await supabase.from('perfiles').select('rol').eq('id', user.id).maybeSingle();
        if (perfil?.rol !== 'ADMIN') return { authorized: false, message: 'Se requiere rol ADMIN.' };
        return { authorized: true };
    }

    const cookies = req.cookies.getAll();
    const userRoleCookie = cookies.find(c => c.name === 'userRole');
    const userEmailCookie = cookies.find(c => c.name === 'userEmail');
    const authStatusCookie = cookies.find(c => c.name === 'auth_status');

    if (
        userRoleCookie?.value?.toLowerCase() === 'admin' &&
        userEmailCookie?.value &&
        authStatusCookie?.value === 'azure_logged_in'
    ) {
        let email = userEmailCookie.value;
        try {
            email = decodeURIComponent(email);
        } catch {
            // keep raw
        }
        const { data: perfil } = await supabase
            .from('perfiles')
            .select('rol')
            .eq('email', email.toLowerCase().trim())
            .maybeSingle();
        if (perfil?.rol === 'ADMIN') return { authorized: true };
    }

    return { authorized: false, message: 'No autorizado.' };
}

async function ensureGestoraId(supabase: SupabaseClient, perfilId: string, activateIfFound: boolean): Promise<string | null> {
    const { data: perfil } = await supabase
        .from('perfiles')
        .select('id, email, nombre_completo')
        .eq('id', perfilId)
        .maybeSingle();

    if (!perfil) return null;

    const normalizedEmail = perfil.email.toLowerCase().trim();

    const { data: byAuth } = await supabase
        .from('gestoras')
        .select('id')
        .eq('auth_user_id', perfil.id)
        .maybeSingle();

    if (byAuth) {
        if (activateIfFound) {
            await supabase.from('gestoras').update({ status: 'active' }).eq('id', byAuth.id);
        }
        return byAuth.id;
    }

    const { data: byEmail } = await supabase
        .from('gestoras')
        .select('id')
        .eq('email', normalizedEmail)
        .maybeSingle();

    if (byEmail) {
        if (activateIfFound) {
            await supabase
                .from('gestoras')
                .update({ auth_user_id: perfil.id, status: 'active' })
                .eq('id', byEmail.id);
        }
        return byEmail.id;
    }

    if (!activateIfFound) return null;

    const { data: created, error } = await supabase
        .from('gestoras')
        .insert({
            auth_user_id: perfil.id,
            email: normalizedEmail,
            name: perfil.nombre_completo || normalizedEmail.split('@')[0],
            status: 'active',
        })
        .select('id')
        .single();

    if (error) throw error;
    return created.id;
}

const FINAL_STATUS_IDS = new Set([
    'ticket_cerrado',
    'ticket_rechazado',
    'ticket_cancelado',
    'cerrado',
    'finalizado',
    'cancelado',
    'rechazado',
]);

export async function POST(req: NextRequest) {
    try {
        const auth = await verifyAdmin(req);
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.message }, { status: 403 });
        }

        const body = await req.json();
        const {
            fromUserId,
            toUserId,
            includeOpenTickets = true,
            includeClosedTickets = false,
            deactivateFromUser = true,
        } = body || {};

        if (!fromUserId || !toUserId) {
            return NextResponse.json({ error: 'Debes seleccionar la gestora saliente y la nueva gestora.' }, { status: 400 });
        }
        if (fromUserId === toUserId) {
            return NextResponse.json({ error: 'La gestora de origen y destino no pueden ser la misma.' }, { status: 400 });
        }

        const supabase = getAdminClient();

        const fromGestoraId = await ensureGestoraId(supabase, fromUserId, false);
        const toGestoraId = await ensureGestoraId(supabase, toUserId, true);

        if (!toGestoraId) {
            return NextResponse.json({ error: 'No se encontró el perfil de la nueva gestora.' }, { status: 404 });
        }

        const summary = {
            clients: 0,
            zonas: 0,
            branches: 0,
            branchAssignments: 0,
            tickets: 0,
        };

        if (fromGestoraId) {
            // 1. Transfer clients
            const { data: clientsData, error: clientsErr } = await supabase
                .from('clients')
                .update({ gestora_asignada_id: toGestoraId })
                .eq('gestora_asignada_id', fromGestoraId)
                .select('id');
            if (clientsErr) throw clientsErr;
            summary.clients = clientsData?.length || 0;

            // 2. Transfer zonas
            const { data: zonasData, error: zonasErr } = await supabase
                .from('zonas')
                .update({ gestora_asignada_id: toGestoraId })
                .eq('gestora_asignada_id', fromGestoraId)
                .select('id');
            if (zonasErr) throw zonasErr;
            summary.zonas = zonasData?.length || 0;

            // 3. Transfer branch_offices
            const { data: branchesData, error: branchesErr } = await supabase
                .from('branch_offices')
                .update({ gestora_asignada_id: toGestoraId })
                .eq('gestora_asignada_id', fromGestoraId)
                .select('id');
            if (branchesErr) throw branchesErr;
            summary.branches = branchesData?.length || 0;

            // 4. Transfer gestora_branch_assignments avoiding duplicates
            const { data: fromAssigns } = await supabase
                .from('gestora_branch_assignments')
                .select('branch_id')
                .eq('gestora_id', fromGestoraId);

            if (fromAssigns && fromAssigns.length > 0) {
                const { data: existingToAssigns } = await supabase
                    .from('gestora_branch_assignments')
                    .select('branch_id')
                    .eq('gestora_id', toGestoraId);

                const existingSet = new Set((existingToAssigns || []).map((r: { branch_id: string }) => r.branch_id));
                const toInsert = fromAssigns
                    .filter((r: { branch_id: string }) => !existingSet.has(r.branch_id))
                    .map((r: { branch_id: string }) => ({
                        gestora_id: toGestoraId,
                        branch_id: r.branch_id,
                    }));

                if (toInsert.length > 0) {
                    const { error: insAssignErr } = await supabase
                        .from('gestora_branch_assignments')
                        .insert(toInsert);
                    if (insAssignErr) throw insAssignErr;
                }

                await supabase
                    .from('gestora_branch_assignments')
                    .delete()
                    .eq('gestora_id', fromGestoraId);

                summary.branchAssignments = fromAssigns.length;
            }

            // 5. Transfer tickets (active and/or closed) using real `status_id` + `metadata`
            if (includeOpenTickets || includeClosedTickets) {
                const { data: candidateTickets, error: fetchTicketsErr } = await supabase
                    .from('tickets')
                    .select('id, status_id, metadata')
                    .eq('gestora_id', fromGestoraId);

                if (fetchTicketsErr) throw fetchTicketsErr;

                const ticketsToTransfer = (candidateTickets || []).filter((t: { id: string; status_id?: string | null; metadata?: Record<string, unknown> | null }) => {
                    const sid = String(t.status_id || t.metadata?.estadoId || t.metadata?.status_id || '').toLowerCase();
                    const isFinal = FINAL_STATUS_IDS.has(sid);
                    if (isFinal) return Boolean(includeClosedTickets);
                    return Boolean(includeOpenTickets);
                });

                for (const t of ticketsToTransfer) {
                    const nextMetadata = t.metadata && typeof t.metadata === 'object'
                        ? { ...t.metadata, gestora_id: toGestoraId }
                        : { gestora_id: toGestoraId };
                    const { error: updErr } = await supabase
                        .from('tickets')
                        .update({ gestora_id: toGestoraId, metadata: nextMetadata })
                        .eq('id', t.id);
                    if (updErr) throw updErr;
                    summary.tickets += 1;
                }
            }

            if (deactivateFromUser) {
                await supabase
                    .from('gestoras')
                    .update({ status: 'inactive' })
                    .eq('id', fromGestoraId);
            }
        }

        if (deactivateFromUser) {
            await supabase
                .from('perfiles')
                .update({ rol: 'SIN_ACCESO' })
                .eq('id', fromUserId);
        }

        return NextResponse.json({
            success: true,
            summary,
            message: `Traspaso completado: ${summary.clients} clientes, ${summary.zonas} zonas, ${summary.branches + summary.branchAssignments} agencias y ${summary.tickets} tickets activos.`,
        });
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Error al traspasar cartera de gestora.';
        console.error('[TRANSFER GESTORA API] Error:', msg);
        return NextResponse.json({ error: msg }, { status: 500 });
    }
}
