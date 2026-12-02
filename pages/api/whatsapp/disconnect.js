/**
 * POST /api/whatsapp/disconnect
 * Auto-atendimento: o próprio usuário desconecta seu WhatsApp.
 * - Deregistra o número na Meta (POST /{phone_number_id}/deregister)
 * - Verifica se o deregister foi efetivo
 * - Limpa phone_number_id, waba_id do bot
 * - Marca bot como inativo
 * - Não deleta conversas/mensagens (mantém histórico)
 * - Não deleta o tenant nem a conta do usuário
 * 
 * Body: { bot_id: string }
 * Requer: sessão autenticada (usuário dono do bot)
 */
import { supabase, supabaseAdmin } from '../../../lib/supabase'
import { releaseNumber } from '../../../lib/wabaCleanup'

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })

  const { bot_id } = req.body
  if (!bot_id) return res.status(400).json({ error: 'bot_id é obrigatório' })

  // Autenticar via header Bearer
  const authHeader = req.headers.authorization
  if (!authHeader) return res.status(401).json({ error: 'Não autenticado' })
  const token = authHeader.replace('Bearer ', '')
  const { data: { user }, error: authErr } = await supabase.auth.getUser(token)
  if (authErr || !user) return res.status(401).json({ error: 'Sessão inválida' })

  const db = supabaseAdmin()

  // Buscar o tenant do usuário
  const { data: member } = await db
    .from('tenant_members')
    .select('tenant_id, role')
    .eq('user_id', user.id)
    .limit(1)
    .maybeSingle()

  if (!member) return res.status(403).json({ error: 'Sem tenant vinculado' })

  // Buscar o bot e confirmar que pertence ao tenant do usuário
  const { data: bot, error: botErr } = await db
    .from('bots')
    .select('*')
    .eq('id', bot_id)
    .eq('tenant_id', member.tenant_id)
    .maybeSingle()

  if (botErr || !bot) return res.status(404).json({ error: 'Bot não encontrado ou sem permissão' })

  const results = { steps: [] }
  let metaDeregistered = false

  // 1. Deregister na Meta (se tiver phone_number_id)
  if (bot.phone_number_id) {
    const metaToken = process.env.META_SYSTEM_USER_TOKEN || process.env.WHATSAPP_ACCESS_TOKEN_2
    if (metaToken) {
      try {
        const metaResp = await fetch(`https://graph.facebook.com/v25.0/${bot.phone_number_id}/deregister`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${metaToken}` },
        })
        const metaData = await metaResp.json()

        // Verificar resultado
        if (metaData.success === true) {
          metaDeregistered = true
          results.steps.push({ step: 'meta_deregister', success: true, message: 'Número descadastrado da Meta com sucesso' })
        } else if (metaData.error?.error_subcode === 133010) {
          // Já estava descadastrado — tudo bem
          metaDeregistered = true
          results.steps.push({ step: 'meta_deregister', success: true, message: 'Número já estava descadastrado da Meta', already_deregistered: true })
        } else {
          results.steps.push({ step: 'meta_deregister', success: false, error: metaData.error?.message || 'Erro desconhecido na Meta', result: metaData })
        }
      } catch (e) {
        results.steps.push({ step: 'meta_deregister', success: false, error: e.message })
      }
    } else {
      results.steps.push({ step: 'meta_deregister', skipped: 'Token não configurado' })
    }
  } else {
    results.steps.push({ step: 'meta_deregister', skipped: 'Bot sem phone_number_id' })
  }

  // 2. Liberação real do número: confere o estado na Meta e, quando o número
  //    continua vinculado à conta do WhatsApp Business, devolve o passo manual
  //    (a Meta não permite excluir número por API) em vez de dizer "liberado".
  let wabaCleanup = null
  if (bot.phone_number_id) {
    const metaToken = process.env.META_SYSTEM_USER_TOKEN || process.env.WHATSAPP_ACCESS_TOKEN_2
    try {
      wabaCleanup = await releaseNumber({
        phoneNumberId: bot.phone_number_id,
        wabaId: bot.waba_id || process.env.ARKIEL_SHARED_WABA_ID,
        token: metaToken,
      })
      results.steps.push({
        step: 'waba_release',
        success: !wabaCleanup.manual_required,
        warning: wabaCleanup.manual_required
          ? 'Número segue vinculado à conta do WhatsApp Business (a Meta não permite excluir por API)'
          : null,
        status: wabaCleanup.status,
      })
    } catch (e) {
      results.steps.push({ step: 'waba_release', success: false, error: e.message })
    }
  } else {
    results.steps.push({ step: 'waba_release', skipped: 'Bot sem phone_number_id' })
  }

  // 3. Fechar conversas abertas
  const { error: convErr } = await db
    .from('conversations')
    .update({ status: 'closed' })
    .eq('bot_id', bot_id)
    .in('status', ['open', 'bot', 'human'])

  results.steps.push({ step: 'close_conversations', success: !convErr, error: convErr?.message })

  // 4. Desanexar o histórico do bot (fica com o tenant) — evita que o CASCADE
  //    apague mensagens, conversas e pedidos quando o bot for excluído.
  const detachTables = ['messages', 'conversations', 'payments', 'appointments', 'analytics_events', 'whatsapp_orders', 'conversation_windows']
  for (const table of detachTables) {
    const { error } = await db.from(table).update({ bot_id: null }).eq('bot_id', bot_id)
    results.steps.push({ step: `detach_${table}`, success: !error, error: error?.message })
  }

  // 5. Excluir o bot — o número sai da plataforma, então o bot vinculado a ele
  //    sai junto (regra do produto: bot é consequência do número).
  const { error: delErr } = await db.from('bots').delete().eq('id', bot_id)
  results.steps.push({ step: 'delete_bot', success: !delErr, error: delErr?.message })

  if (delErr) {
    // Não deixa o bot preso em estado meio-desconectado se a exclusão falhar.
    await db.from('bots').update({
      status: 'inactive', phone_number_id: null, waba_id: null, access_token: null,
      pending_phone_number_id: null, pending_display_number: null, updated_at: new Date().toISOString(),
    }).eq('id', bot_id)
  }

  // Resumo final — a mensagem diz exatamente o que aconteceu na Meta.
  let message
  if (wabaCleanup?.manual_required) {
    message = 'WhatsApp desconectado. O número saiu do ar na API, mas continua vinculado à sua conta do WhatsApp Business — a Meta não permite remover por API. Exclua em WhatsApp Manager → Números de telefone para poder reutilizar o número no app.'
  } else if (metaDeregistered) {
    message = 'WhatsApp desconectado e número liberado na Meta.'
  } else {
    message = 'WhatsApp desconectado localmente. Verifique os detalhes do deregister na Meta.'
  }
  if (!delErr) message += ' O bot vinculado ao número foi excluído.'

  return res.status(200).json({
    ok: true,
    message,
    bot_name: bot.name,
    meta_deregistered: metaDeregistered,
    waba_cleanup: wabaCleanup,
    results,
  })
}
