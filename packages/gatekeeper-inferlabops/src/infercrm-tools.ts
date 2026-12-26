/** inferCRM uses the existing source adapter's permission-checked MCP catalog. */
export const INFERCRM_TOOLS = [
  "crm_company_list", "crm_company_get", "crm_contact_list", "crm_contact_get",
  "crm_deal_list", "crm_deal_get", "crm_company_create", "crm_company_update",
  "crm_company_archive", "crm_contact_create", "crm_contact_update", "crm_contact_archive",
  "crm_deal_create", "crm_deal_update", "crm_deal_archive", "crm_proposal_get",
] as const;
