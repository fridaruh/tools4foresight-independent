/**
 * Configuración de la telemetría de consumo (Fase 2). Solo la ve la platform admin.
 *
 * Umbral VISUAL: la organización cuyo costo del mes supera esta cifra se marca en
 * rojo en /admin y en su vista /admin/consumo/[orgId]. No bloquea nada, no manda
 * correo, no es una cuota.
 */
export const ORG_MONTHLY_COST_ALERT_USD = 50;
