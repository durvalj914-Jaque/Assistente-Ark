/**
 * Liberação do número na Meta — o que a API faz e o que ela NÃO faz.
 *
 * A Graph API NÃO permite excluir um número de telefone de uma WABA:
 * DELETE /{phone_number_id} sempre devolve "Unsupported delete request"
 * (comportamento documentado da Meta, confirmado nos fóruns oficiais).
 * A exclusão existe só no WhatsApp Manager, na lixeira ao lado do número.
 *
 * A API faz o `deregister`, que tira o número do ar (status DISCONNECTED),
 * mas o número continua VINCULADO à conta do WhatsApp Business. Enquanto
 * estiver vinculado, o mesmo número não pode ser cadastrado no WhatsApp
 * Business App ("número temporariamente indisponível") nem reaproveitado em
 * outro fluxo — e era exatamente aí que o painel mentia, dizendo "liberado".
 *
 * Este módulo centraliza a checagem e devolve o estado real + o passo manual
 * + o link direto, para o painel nunca mais prometer o que a Meta não entrega.
 */

const GRAPH = 'https://graph.facebook.com/v25.0'

export function whatsappManagerUrl(wabaId) {
  const base = 'https://business.facebook.com/latest/whatsapp_manager/phone_numbers/'
  return wabaId ? `${base}?asset_id=${wabaId}&tab=phone-numbers` : base
}

export const MANUAL_STEPS = [
  'Abra o WhatsApp Manager (link abaixo)',
  'Em "Números de telefone", clique na lixeira ao lado do número',
  'Confirme a exclusão',
]

/** Lê o estado real do número na Meta. */
export async function inspectNumber(phoneNumberId, token) {
  if (!phoneNumberId || !token) return { exists: false, reason: 'sem_identificadores' }
  try {
    const r = await fetch(
      `${GRAPH}/${phoneNumberId}?fields=display_phone_number,verified_name,status,platform_type,is_on_biz_app&access_token=${token}`,
      { signal: AbortSignal.timeout ? AbortSignal.timeout(12000) : undefined }
    )
    const d = await r.json()
    if (d.error) return { exists: false, error: d.error.message, code: d.error.code }
    return {
      exists: true,
      status: d.status || null,
      display_phone_number: d.display_phone_number || null,
      verified_name: d.verified_name || null,
      platform_type: d.platform_type || null,
      is_on_biz_app: d.is_on_biz_app === true,
    }
  } catch (e) {
    return { exists: false, error: e.message }
  }
}

/**
 * Tenta liberar o número de verdade e devolve o que realmente aconteceu.
 * - Tenta o DELETE (hoje a Meta recusa; fica registrado para o dia em que aceitar)
 * - Confere o estado final
 * - Se o número continuar vinculado, marca manual_required com link e passos
 */
export async function releaseNumber({ phoneNumberId, wabaId, token }) {
  const out = {
    phone_number_id: phoneNumberId || null,
    api_released: false,
    still_in_waba: false,
    manual_required: false,
    status: null,
    display_phone_number: null,
    manual_url: whatsappManagerUrl(wabaId),
    manual_steps: MANUAL_STEPS,
  }

  if (!phoneNumberId) {
    out.api_released = true
    return out
  }

  // 1. DELETE best-effort (documentado como não suportado hoje)
  if (token) {
    try {
      const r = await fetch(`${GRAPH}/${phoneNumberId}?access_token=${token}`, { method: 'DELETE' })
      const d = await r.json().catch(() => ({}))
      out.delete_attempt = d.success === true ? 'deleted' : (d.error?.message || 'sem_resposta')
    } catch (e) {
      out.delete_attempt = e.message
    }
  }

  // 2. Estado real depois da tentativa
  const info = await inspectNumber(phoneNumberId, token)
  out.status = info.status || null
  out.display_phone_number = info.display_phone_number || null

  if (!info.exists) {
    out.api_released = true
    return out
  }

  // 3. O número existe: saiu do ar (deregister) mas segue vinculado à conta
  out.api_released = info.status === 'DISCONNECTED'
  out.still_in_waba = true
  out.manual_required = true
  return out
}
