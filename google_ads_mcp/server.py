#!/usr/bin/env python3
"""Google Ads MCP server — gerenciamento completo de campanhas, anúncios e recursos.

Ferramentas disponíveis:

  LEITURA:
    google_ads_search                   — consulta GAQL genérica
    google_ads_list_customers           — lista contas acessíveis
    google_ads_list_ad_groups           — lista grupos de anúncios de uma campanha
    google_ads_list_ads                 — lista anúncios de um grupo
    google_ads_list_campaign_assets     — lista recursos vinculados a uma campanha

  ESCRITA — Campanhas:
    google_ads_create_campaign          — cria campanha (sempre pausada)
    google_ads_pause_campaign           — pausa campanha
    google_ads_activate_campaign        — ativa campanha
    google_ads_update_budget            — altera orçamento diário
    google_ads_update_campaign_name     — renomeia campanha

  ESCRITA — Grupos de Anúncios:
    google_ads_create_ad_group          — cria grupo de anúncios
    google_ads_pause_ad_group           — pausa grupo
    google_ads_activate_ad_group        — ativa grupo
    google_ads_update_ad_group_bid      — altera CPC máximo do grupo

  ESCRITA — Anúncios (RSA):
    google_ads_create_rsa               — cria Responsive Search Ad
    google_ads_pause_ad                 — pausa anúncio
    google_ads_activate_ad              — ativa anúncio
    google_ads_update_ad_text           — edita títulos/descrições de RSA

  ESCRITA — Recursos de Anúncio (Assets):
    google_ads_create_callout           — cria Frase de Destaque
    google_ads_create_sitelink          — cria Sitelink
    google_ads_create_structured_snippet — cria Snippet Estruturado
    google_ads_create_call_asset        — cria recurso de Chamada
    google_ads_toggle_campaign_asset    — ativa ou pausa qualquer recurso vinculado
"""

import logging
from typing import Any

from google.ads.googleads.client import GoogleAdsClient
from google.ads.googleads.errors import GoogleAdsException
from mcp.server.fastmcp import FastMCP

logging.basicConfig(level=logging.WARNING)
logger = logging.getLogger(__name__)

mcp = FastMCP("google-ads-full")


# ---------------------------------------------------------------------------
# Cliente e utilitários
# ---------------------------------------------------------------------------

def _client(customer_id: str | None = None) -> GoogleAdsClient:
    """Carrega o cliente Google Ads.

    Define login_customer_id igual ao customer_id sendo consultado,
    o que permite acessar qualquer conta diretamente sem depender
    de uma MCC específica configurada no yaml.
    """
    import yaml
    from pathlib import Path

    yaml_path = Path.home() / 'google-ads.yaml'
    with open(yaml_path) as f:
        cfg = yaml.safe_load(f)

    if customer_id:
        cfg['login_customer_id'] = str(customer_id)

    return GoogleAdsClient.load_from_dict(cfg)


def _ga_err(exc: GoogleAdsException) -> str:
    msgs = [f"{e.error_code}: {e.message}" for e in exc.failure.errors]
    return "; ".join(msgs) if msgs else str(exc)


def _to_micros(brl: float) -> int:
    return int(brl * 1_000_000)


def _from_micros(micros: int) -> float:
    return micros / 1_000_000


def _enum_name(val) -> str:
    try:
        return val.name
    except AttributeError:
        return str(val)


def _row_to_dict(row, paths: list[str]) -> dict[str, Any]:
    entry: dict[str, Any] = {}
    for field_path in paths:
        parts = field_path.split(".")
        obj = row
        for part in parts:
            obj = getattr(obj, part, None)
            if obj is None:
                break
        if obj is not None:
            entry[field_path] = _enum_name(obj)
    return entry


# ---------------------------------------------------------------------------
# LEITURA
# ---------------------------------------------------------------------------

@mcp.tool()
def google_ads_search(customer_id: str, query: str) -> list[dict[str, Any]]:
    """Executa uma consulta GAQL e retorna os resultados.

    Args:
        customer_id: ID da conta sem hífens (ex: "9788228633").
        query: GAQL completa. Ex: SELECT campaign.id, campaign.name FROM campaign
    """
    c = _client(customer_id)
    svc = c.get_service("GoogleAdsService")
    try:
        rows = []
        for batch in svc.search_stream(customer_id=customer_id, query=query):
            for row in batch.results:
                rows.append(_row_to_dict(row, batch.field_mask.paths))
        return rows
    except GoogleAdsException as exc:
        return [{"error": _ga_err(exc)}]


@mcp.tool()
def google_ads_list_customers() -> list[dict[str, Any]]:
    """Lista todas as contas acessíveis com ID e nome.

    Para cada conta retornada, use o campo 'customer_id' nas demais ferramentas.
    Contas que retornarem erro de permissão devem ser acessadas passando o
    próprio ID como customer_id na consulta — o servidor ajusta o login automaticamente.
    """
    c = _client()
    try:
        resource_names = c.get_service("CustomerService").list_accessible_customers().resource_names
        results = []
        for rn in resource_names:
            cid = rn.split("/")[-1]
            try:
                info = google_ads_search(cid, "SELECT customer.id, customer.descriptive_name, customer.manager FROM customer LIMIT 1")
                if info and "error" not in info[0]:
                    results.append({
                        "customer_id": cid,
                        "name": info[0].get("customer.descriptive_name", ""),
                        "is_manager": info[0].get("customer.manager", False),
                    })
                else:
                    results.append({"customer_id": cid, "name": "", "error": str(info)})
            except Exception as e:
                results.append({"customer_id": cid, "name": "", "error": str(e)})
        return results
    except GoogleAdsException as exc:
        return [{"error": _ga_err(exc)}]


@mcp.tool()
def google_ads_list_ad_groups(customer_id: str, campaign_id: str) -> list[dict[str, Any]]:
    """Lista grupos de anúncios de uma campanha com id, nome, status e CPC máximo.

    Args:
        customer_id: ID da conta.
        campaign_id: ID numérico da campanha.
    """
    query = (
        "SELECT ad_group.id, ad_group.name, ad_group.status, "
        "ad_group.cpc_bid_micros "
        f"FROM ad_group WHERE campaign.id = '{campaign_id}' "
        "AND ad_group.status != 'REMOVED'"
    )
    rows = google_ads_search(customer_id, query)
    for r in rows:
        if "ad_group.cpc_bid_micros" in r:
            try:
                r["ad_group.cpc_bid_brl"] = _from_micros(int(r["ad_group.cpc_bid_micros"]))
            except (ValueError, TypeError):
                pass
    return rows


@mcp.tool()
def google_ads_list_ads(customer_id: str, ad_group_id: str) -> list[dict[str, Any]]:
    """Lista anúncios RSA de um grupo com id, status, títulos e descrições.

    Args:
        customer_id: ID da conta.
        ad_group_id: ID numérico do grupo de anúncios.
    """
    query = (
        "SELECT ad_group_ad.ad.id, ad_group_ad.ad.type, "
        "ad_group_ad.status, "
        "ad_group_ad.ad.responsive_search_ad.headlines, "
        "ad_group_ad.ad.responsive_search_ad.descriptions, "
        "ad_group_ad.ad.final_urls "
        f"FROM ad_group_ad WHERE ad_group.id = '{ad_group_id}' "
        "AND ad_group_ad.status != 'REMOVED'"
    )
    c = _client(customer_id)
    svc = c.get_service("GoogleAdsService")
    try:
        results = []
        for batch in svc.search_stream(customer_id=customer_id, query=query):
            for row in batch.results:
                ad = row.ad_group_ad.ad
                entry: dict[str, Any] = {
                    "ad_id": str(ad.id),
                    "type": _enum_name(ad.type_),
                    "status": _enum_name(row.ad_group_ad.status),
                    "final_urls": list(ad.final_urls),
                }
                if ad.HasField("responsive_search_ad"):
                    rsa = ad.responsive_search_ad
                    entry["headlines"] = [h.text for h in rsa.headlines]
                    entry["descriptions"] = [d.text for d in rsa.descriptions]
                results.append(entry)
        return results
    except GoogleAdsException as exc:
        return [{"error": _ga_err(exc)}]


@mcp.tool()
def google_ads_list_campaign_assets(
    customer_id: str,
    campaign_id: str,
) -> list[dict[str, Any]]:
    """Lista todos os recursos (assets) vinculados a uma campanha.

    Retorna tipo, status, resource_name do vínculo e conteúdo do recurso.

    Args:
        customer_id: ID da conta.
        campaign_id: ID numérico da campanha.
    """
    query = (
        "SELECT campaign_asset.resource_name, campaign_asset.field_type, "
        "campaign_asset.status, asset.id, asset.name, asset.type, "
        "asset.callout_asset.callout_text, "
        "asset.sitelink_asset.link_text, "
        "asset.sitelink_asset.description1, "
        "asset.sitelink_asset.description2, "
        "asset.structured_snippet_asset.header, "
        "asset.structured_snippet_asset.values, "
        "asset.call_asset.phone_number, "
        "asset.call_asset.country_code "
        f"FROM campaign_asset WHERE campaign.id = '{campaign_id}'"
    )
    c = _client(customer_id)
    svc = c.get_service("GoogleAdsService")
    try:
        results = []
        for batch in svc.search_stream(customer_id=customer_id, query=query):
            for row in batch.results:
                ca = row.campaign_asset
                a = row.asset
                entry: dict[str, Any] = {
                    "campaign_asset_resource_name": ca.resource_name,
                    "field_type": _enum_name(ca.field_type),
                    "status": _enum_name(ca.status),
                    "asset_id": str(a.id),
                    "asset_type": _enum_name(a.type_),
                }
                if a.callout_asset.callout_text:
                    entry["callout_text"] = a.callout_asset.callout_text
                if a.sitelink_asset.link_text:
                    sl = a.sitelink_asset
                    entry["sitelink"] = {
                        "link_text": sl.link_text,
                        "description1": sl.description1,
                        "description2": sl.description2,
                        "final_urls": list(sl.final_urls),
                    }
                if a.structured_snippet_asset.header:
                    ss = a.structured_snippet_asset
                    entry["structured_snippet"] = {
                        "header": ss.header,
                        "values": list(ss.values),
                    }
                if a.call_asset.phone_number:
                    entry["call"] = {
                        "phone_number": a.call_asset.phone_number,
                        "country_code": a.call_asset.country_code,
                    }
                results.append(entry)
        return results
    except GoogleAdsException as exc:
        return [{"error": _ga_err(exc)}]


# ---------------------------------------------------------------------------
# CAMPANHAS — escrita
# ---------------------------------------------------------------------------

@mcp.tool()
def google_ads_create_campaign(
    customer_id: str,
    name: str,
    daily_budget_brl: float,
    start_date: str,
    end_date: str | None = None,
    channel_type: str = "SEARCH",
    bidding_strategy: str = "MANUAL_CPC",
    target_cpa_brl: float | None = None,
    target_roas: float | None = None,
) -> dict[str, Any]:
    """Cria uma nova campanha no Google Ads. Sempre criada no status PAUSADO.

    Args:
        customer_id: ID da conta.
        name: Nome da campanha.
        daily_budget_brl: Orçamento diário em reais (ex: 100.0).
        start_date: Data de início no formato YYYY-MM-DD.
        end_date: Data de término no formato YYYY-MM-DD (opcional).
        channel_type: SEARCH, DISPLAY, PERFORMANCE_MAX. Padrão: SEARCH.
        bidding_strategy: MANUAL_CPC, TARGET_CPA, TARGET_ROAS, MAXIMIZE_CONVERSIONS,
                          MAXIMIZE_CONVERSION_VALUE, ENHANCED_CPC. Padrão: MANUAL_CPC.
        target_cpa_brl: CPA alvo em reais (apenas para bidding TARGET_CPA).
        target_roas: ROAS alvo como decimal, ex: 3.5 = 350% (apenas para TARGET_ROAS).
    """
    c = _client(customer_id)

    # 1. Cria orçamento
    budget_svc = c.get_service("CampaignBudgetService")
    budget_op = c.get_type("CampaignBudgetOperation")
    budget = budget_op.create
    budget.name = f"Orçamento — {name}"
    budget.amount_micros = _to_micros(daily_budget_brl)
    budget.delivery_method = c.enums.BudgetDeliveryMethodEnum.STANDARD
    try:
        budget_resp = budget_svc.mutate_campaign_budgets(
            customer_id=str(customer_id), operations=[budget_op]
        )
        budget_resource = budget_resp.results[0].resource_name
    except GoogleAdsException as exc:
        return {"error": f"Falha ao criar orçamento: {_ga_err(exc)}"}

    # 2. Cria campanha
    campaign_svc = c.get_service("CampaignService")
    campaign_op = c.get_type("CampaignOperation")
    campaign = campaign_op.create
    campaign.name = name
    campaign.status = c.enums.CampaignStatusEnum.PAUSED
    campaign.campaign_budget = budget_resource
    campaign.start_date = start_date
    if end_date:
        campaign.end_date = end_date

    channel_map = {
        "SEARCH": c.enums.AdvertisingChannelTypeEnum.SEARCH,
        "DISPLAY": c.enums.AdvertisingChannelTypeEnum.DISPLAY,
        "PERFORMANCE_MAX": c.enums.AdvertisingChannelTypeEnum.PERFORMANCE_MAX,
    }
    campaign.advertising_channel_type = channel_map.get(
        channel_type.upper(), c.enums.AdvertisingChannelTypeEnum.SEARCH
    )

    bs = bidding_strategy.upper()
    if bs == "MANUAL_CPC":
        campaign.manual_cpc.enhanced_cpc_enabled = False
    elif bs == "ENHANCED_CPC":
        campaign.manual_cpc.enhanced_cpc_enabled = True
    elif bs == "MAXIMIZE_CONVERSIONS":
        campaign.maximize_conversions.target_cpa_micros = 0
    elif bs == "MAXIMIZE_CONVERSION_VALUE":
        campaign.maximize_conversion_value.target_roas = 0
    elif bs == "TARGET_CPA":
        campaign.target_cpa.target_cpa_micros = _to_micros(target_cpa_brl or 0)
    elif bs == "TARGET_ROAS":
        campaign.target_roas.target_roas = target_roas or 0

    try:
        resp = campaign_svc.mutate_campaigns(
            customer_id=str(customer_id), operations=[campaign_op]
        )
        return {
            "resource_name": resp.results[0].resource_name,
            "status": "PAUSED",
            "daily_budget_brl": daily_budget_brl,
            "aviso": "Campanha criada pausada. Use google_ads_activate_campaign para ativar.",
        }
    except GoogleAdsException as exc:
        return {"error": _ga_err(exc)}


@mcp.tool()
def google_ads_pause_campaign(customer_id: str, campaign_id: str) -> dict[str, Any]:
    """Pausa uma campanha.

    Args:
        customer_id: ID da conta.
        campaign_id: ID numérico da campanha.
    """
    c = _client(customer_id)
    svc = c.get_service("CampaignService")
    op = c.get_type("CampaignOperation")
    op.update.resource_name = svc.campaign_path(customer_id, campaign_id)
    op.update.status = c.enums.CampaignStatusEnum.PAUSED
    op.update_mask.paths.append("status")
    try:
        resp = svc.mutate_campaigns(customer_id=str(customer_id), operations=[op])
        return {"resource_name": resp.results[0].resource_name, "status": "PAUSED"}
    except GoogleAdsException as exc:
        return {"error": _ga_err(exc)}


@mcp.tool()
def google_ads_activate_campaign(customer_id: str, campaign_id: str) -> dict[str, Any]:
    """Ativa uma campanha pausada.

    Args:
        customer_id: ID da conta.
        campaign_id: ID numérico da campanha.
    """
    c = _client(customer_id)
    svc = c.get_service("CampaignService")
    op = c.get_type("CampaignOperation")
    op.update.resource_name = svc.campaign_path(customer_id, campaign_id)
    op.update.status = c.enums.CampaignStatusEnum.ENABLED
    op.update_mask.paths.append("status")
    try:
        resp = svc.mutate_campaigns(customer_id=str(customer_id), operations=[op])
        return {"resource_name": resp.results[0].resource_name, "status": "ENABLED"}
    except GoogleAdsException as exc:
        return {"error": _ga_err(exc)}


@mcp.tool()
def google_ads_update_budget(
    customer_id: str,
    campaign_id: str,
    new_daily_budget_brl: float,
) -> dict[str, Any]:
    """Altera o orçamento diário de uma campanha.

    Args:
        customer_id: ID da conta.
        campaign_id: ID numérico da campanha.
        new_daily_budget_brl: Novo valor diário em reais.
    """
    c = _client(customer_id)
    svc = c.get_service("GoogleAdsService")
    query = (
        f"SELECT campaign.campaign_budget FROM campaign "
        f"WHERE campaign.id = '{campaign_id}'"
    )
    try:
        budget_resource = None
        for batch in svc.search_stream(customer_id=str(customer_id), query=query):
            for row in batch.results:
                budget_resource = row.campaign.campaign_budget
        if not budget_resource:
            return {"error": f"Campanha {campaign_id} não encontrada."}

        budget_svc = c.get_service("CampaignBudgetService")
        op = c.get_type("CampaignBudgetOperation")
        op.update.resource_name = budget_resource
        op.update.amount_micros = _to_micros(new_daily_budget_brl)
        op.update_mask.paths.append("amount_micros")
        resp = budget_svc.mutate_campaign_budgets(
            customer_id=str(customer_id), operations=[op]
        )
        return {
            "resource_name": resp.results[0].resource_name,
            "new_daily_budget_brl": new_daily_budget_brl,
        }
    except GoogleAdsException as exc:
        return {"error": _ga_err(exc)}


@mcp.tool()
def google_ads_update_campaign_name(
    customer_id: str,
    campaign_id: str,
    new_name: str,
) -> dict[str, Any]:
    """Renomeia uma campanha.

    Args:
        customer_id: ID da conta.
        campaign_id: ID numérico da campanha.
        new_name: Novo nome da campanha.
    """
    c = _client(customer_id)
    svc = c.get_service("CampaignService")
    op = c.get_type("CampaignOperation")
    op.update.resource_name = svc.campaign_path(customer_id, campaign_id)
    op.update.name = new_name
    op.update_mask.paths.append("name")
    try:
        resp = svc.mutate_campaigns(customer_id=str(customer_id), operations=[op])
        return {"resource_name": resp.results[0].resource_name, "new_name": new_name}
    except GoogleAdsException as exc:
        return {"error": _ga_err(exc)}


# ---------------------------------------------------------------------------
# GRUPOS DE ANÚNCIOS — escrita
# ---------------------------------------------------------------------------

@mcp.tool()
def google_ads_create_ad_group(
    customer_id: str,
    campaign_id: str,
    name: str,
    cpc_bid_brl: float = 1.0,
) -> dict[str, Any]:
    """Cria um grupo de anúncios em uma campanha.

    Args:
        customer_id: ID da conta.
        campaign_id: ID numérico da campanha.
        name: Nome do grupo.
        cpc_bid_brl: CPC máximo padrão em reais. Padrão: 1.00.
    """
    c = _client(customer_id)
    svc = c.get_service("AdGroupService")
    op = c.get_type("AdGroupOperation")
    ag = op.create
    ag.name = name
    ag.campaign = c.get_service("CampaignService").campaign_path(customer_id, campaign_id)
    ag.status = c.enums.AdGroupStatusEnum.ENABLED
    ag.type_ = c.enums.AdGroupTypeEnum.SEARCH_STANDARD
    ag.cpc_bid_micros = _to_micros(cpc_bid_brl)
    try:
        resp = svc.mutate_ad_groups(customer_id=str(customer_id), operations=[op])
        return {
            "resource_name": resp.results[0].resource_name,
            "cpc_bid_brl": cpc_bid_brl,
        }
    except GoogleAdsException as exc:
        return {"error": _ga_err(exc)}


@mcp.tool()
def google_ads_pause_ad_group(customer_id: str, ad_group_id: str) -> dict[str, Any]:
    """Pausa um grupo de anúncios.

    Args:
        customer_id: ID da conta.
        ad_group_id: ID numérico do grupo.
    """
    c = _client(customer_id)
    svc = c.get_service("AdGroupService")
    op = c.get_type("AdGroupOperation")
    op.update.resource_name = svc.ad_group_path(customer_id, ad_group_id)
    op.update.status = c.enums.AdGroupStatusEnum.PAUSED
    op.update_mask.paths.append("status")
    try:
        resp = svc.mutate_ad_groups(customer_id=str(customer_id), operations=[op])
        return {"resource_name": resp.results[0].resource_name, "status": "PAUSED"}
    except GoogleAdsException as exc:
        return {"error": _ga_err(exc)}


@mcp.tool()
def google_ads_activate_ad_group(customer_id: str, ad_group_id: str) -> dict[str, Any]:
    """Ativa um grupo de anúncios pausado.

    Args:
        customer_id: ID da conta.
        ad_group_id: ID numérico do grupo.
    """
    c = _client(customer_id)
    svc = c.get_service("AdGroupService")
    op = c.get_type("AdGroupOperation")
    op.update.resource_name = svc.ad_group_path(customer_id, ad_group_id)
    op.update.status = c.enums.AdGroupStatusEnum.ENABLED
    op.update_mask.paths.append("status")
    try:
        resp = svc.mutate_ad_groups(customer_id=str(customer_id), operations=[op])
        return {"resource_name": resp.results[0].resource_name, "status": "ENABLED"}
    except GoogleAdsException as exc:
        return {"error": _ga_err(exc)}


@mcp.tool()
def google_ads_update_ad_group_bid(
    customer_id: str,
    ad_group_id: str,
    cpc_bid_brl: float,
) -> dict[str, Any]:
    """Altera o CPC máximo padrão de um grupo de anúncios.

    Args:
        customer_id: ID da conta.
        ad_group_id: ID numérico do grupo.
        cpc_bid_brl: Novo CPC máximo em reais.
    """
    c = _client(customer_id)
    svc = c.get_service("AdGroupService")
    op = c.get_type("AdGroupOperation")
    op.update.resource_name = svc.ad_group_path(customer_id, ad_group_id)
    op.update.cpc_bid_micros = _to_micros(cpc_bid_brl)
    op.update_mask.paths.append("cpc_bid_micros")
    try:
        resp = svc.mutate_ad_groups(customer_id=str(customer_id), operations=[op])
        return {"resource_name": resp.results[0].resource_name, "cpc_bid_brl": cpc_bid_brl}
    except GoogleAdsException as exc:
        return {"error": _ga_err(exc)}


# ---------------------------------------------------------------------------
# ANÚNCIOS (RSA) — escrita
# ---------------------------------------------------------------------------

@mcp.tool()
def google_ads_create_rsa(
    customer_id: str,
    ad_group_id: str,
    final_url: str,
    headlines: list[str],
    descriptions: list[str],
) -> dict[str, Any]:
    """Cria um Responsive Search Ad (RSA) em um grupo de anúncios.

    Limites: 3–15 títulos (máx 30 chars cada), 2–4 descrições (máx 90 chars cada).
    O anúncio é criado no status PAUSADO por padrão.

    Args:
        customer_id: ID da conta.
        ad_group_id: ID numérico do grupo.
        final_url: URL de destino do anúncio.
        headlines: Lista de títulos (mínimo 3).
        descriptions: Lista de descrições (mínimo 2).
    """
    if len(headlines) < 3:
        return {"error": "Mínimo de 3 títulos obrigatório."}
    if len(descriptions) < 2:
        return {"error": "Mínimo de 2 descrições obrigatório."}

    c = _client(customer_id)
    svc = c.get_service("AdGroupAdService")
    op = c.get_type("AdGroupAdOperation")
    ag_ad = op.create
    ag_ad.ad_group = c.get_service("AdGroupService").ad_group_path(customer_id, ad_group_id)
    ag_ad.status = c.enums.AdGroupAdStatusEnum.PAUSED

    ad = ag_ad.ad
    ad.final_urls.append(final_url)

    for text in headlines:
        asset = c.get_type("AdTextAsset")
        asset.text = text
        ad.responsive_search_ad.headlines.append(asset)

    for text in descriptions:
        asset = c.get_type("AdTextAsset")
        asset.text = text
        ad.responsive_search_ad.descriptions.append(asset)

    try:
        resp = svc.mutate_ad_group_ads(customer_id=str(customer_id), operations=[op])
        return {
            "resource_name": resp.results[0].resource_name,
            "status": "PAUSED",
            "aviso": "Anúncio criado pausado. Use google_ads_activate_ad para ativar.",
        }
    except GoogleAdsException as exc:
        return {"error": _ga_err(exc)}


@mcp.tool()
def google_ads_pause_ad(
    customer_id: str,
    ad_group_id: str,
    ad_id: str,
) -> dict[str, Any]:
    """Pausa um anúncio específico.

    Args:
        customer_id: ID da conta.
        ad_group_id: ID numérico do grupo.
        ad_id: ID numérico do anúncio.
    """
    c = _client(customer_id)
    svc = c.get_service("AdGroupAdService")
    op = c.get_type("AdGroupAdOperation")
    op.update.resource_name = svc.ad_group_ad_path(customer_id, ad_group_id, ad_id)
    op.update.status = c.enums.AdGroupAdStatusEnum.PAUSED
    op.update_mask.paths.append("status")
    try:
        resp = svc.mutate_ad_group_ads(customer_id=str(customer_id), operations=[op])
        return {"resource_name": resp.results[0].resource_name, "status": "PAUSED"}
    except GoogleAdsException as exc:
        return {"error": _ga_err(exc)}


@mcp.tool()
def google_ads_activate_ad(
    customer_id: str,
    ad_group_id: str,
    ad_id: str,
) -> dict[str, Any]:
    """Ativa um anúncio pausado.

    Args:
        customer_id: ID da conta.
        ad_group_id: ID numérico do grupo.
        ad_id: ID numérico do anúncio.
    """
    c = _client(customer_id)
    svc = c.get_service("AdGroupAdService")
    op = c.get_type("AdGroupAdOperation")
    op.update.resource_name = svc.ad_group_ad_path(customer_id, ad_group_id, ad_id)
    op.update.status = c.enums.AdGroupAdStatusEnum.ENABLED
    op.update_mask.paths.append("status")
    try:
        resp = svc.mutate_ad_group_ads(customer_id=str(customer_id), operations=[op])
        return {"resource_name": resp.results[0].resource_name, "status": "ENABLED"}
    except GoogleAdsException as exc:
        return {"error": _ga_err(exc)}


@mcp.tool()
def google_ads_update_ad_text(
    customer_id: str,
    ad_id: str,
    headlines: list[str] | None = None,
    descriptions: list[str] | None = None,
) -> dict[str, Any]:
    """Atualiza títulos e/ou descrições de um RSA existente.

    Substitui a lista inteira. Para manter textos atuais, inclua-os na lista.
    Limites: 3–15 títulos (máx 30 chars), 2–4 descrições (máx 90 chars).

    Args:
        customer_id: ID da conta.
        ad_id: ID numérico do anúncio (use google_ads_list_ads para encontrar).
        headlines: Nova lista completa de títulos (opcional).
        descriptions: Nova lista completa de descrições (opcional).
    """
    if not headlines and not descriptions:
        return {"error": "Forneça pelo menos headlines ou descriptions."}

    c = _client(customer_id)
    svc = c.get_service("AdService")
    op = c.get_type("AdOperation")
    ad = op.update
    ad.resource_name = f"customers/{customer_id}/ads/{ad_id}"

    if headlines:
        for text in headlines:
            asset = c.get_type("AdTextAsset")
            asset.text = text
            ad.responsive_search_ad.headlines.append(asset)
        op.update_mask.paths.append("responsive_search_ad.headlines")

    if descriptions:
        for text in descriptions:
            asset = c.get_type("AdTextAsset")
            asset.text = text
            ad.responsive_search_ad.descriptions.append(asset)
        op.update_mask.paths.append("responsive_search_ad.descriptions")

    try:
        resp = svc.mutate_ads(customer_id=str(customer_id), operations=[op])
        return {
            "resource_name": resp.results[0].resource_name,
            "updated_headlines": len(headlines) if headlines else 0,
            "updated_descriptions": len(descriptions) if descriptions else 0,
        }
    except GoogleAdsException as exc:
        return {"error": _ga_err(exc)}


# ---------------------------------------------------------------------------
# RECURSOS DE ANÚNCIO (Assets) — escrita
# ---------------------------------------------------------------------------

def _create_and_link_asset(
    c: GoogleAdsClient,
    customer_id: str,
    campaign_id: str,
    asset_op,
    field_type_enum,
) -> dict[str, Any]:
    """Cria um Asset e vincula à campanha em duas etapas."""
    asset_svc = c.get_service("AssetService")
    try:
        asset_resp = asset_svc.mutate_assets(
            customer_id=str(customer_id), operations=[asset_op]
        )
        asset_resource = asset_resp.results[0].resource_name
    except GoogleAdsException as exc:
        return {"error": f"Falha ao criar asset: {_ga_err(exc)}"}

    ca_svc = c.get_service("CampaignAssetService")
    ca_op = c.get_type("CampaignAssetOperation")
    ca = ca_op.create
    ca.asset = asset_resource
    ca.campaign = c.get_service("CampaignService").campaign_path(customer_id, campaign_id)
    ca.field_type = field_type_enum
    try:
        ca_resp = ca_svc.mutate_campaign_assets(
            customer_id=str(customer_id), operations=[ca_op]
        )
        return {
            "asset_resource_name": asset_resource,
            "campaign_asset_resource_name": ca_resp.results[0].resource_name,
        }
    except GoogleAdsException as exc:
        return {"error": f"Asset criado ({asset_resource}) mas falha ao vincular à campanha: {_ga_err(exc)}"}


@mcp.tool()
def google_ads_create_callout(
    customer_id: str,
    campaign_id: str,
    callout_text: str,
) -> dict[str, Any]:
    """Cria uma Frase de Destaque (Callout) e vincula a uma campanha.

    Máximo de 25 caracteres.

    Args:
        customer_id: ID da conta.
        campaign_id: ID numérico da campanha.
        callout_text: Texto da frase de destaque (máx 25 chars).
    """
    if len(callout_text) > 25:
        return {"error": f"Frase de destaque deve ter no máximo 25 caracteres (atual: {len(callout_text)})."}

    c = _client(customer_id)
    op = c.get_type("AssetOperation")
    op.create.callout_asset.callout_text = callout_text

    return _create_and_link_asset(
        c, customer_id, campaign_id, op,
        c.enums.AssetFieldTypeEnum.CALLOUT,
    )


@mcp.tool()
def google_ads_create_sitelink(
    customer_id: str,
    campaign_id: str,
    link_text: str,
    final_url: str,
    description1: str = "",
    description2: str = "",
) -> dict[str, Any]:
    """Cria um Sitelink e vincula a uma campanha.

    Args:
        customer_id: ID da conta.
        campaign_id: ID numérico da campanha.
        link_text: Texto do link (máx 25 chars).
        final_url: URL de destino do sitelink.
        description1: Primeira linha de descrição (máx 35 chars, opcional).
        description2: Segunda linha de descrição (máx 35 chars, opcional).
    """
    c = _client(customer_id)
    op = c.get_type("AssetOperation")
    sl = op.create.sitelink_asset
    sl.link_text = link_text
    sl.final_urls.append(final_url)
    if description1:
        sl.description1 = description1
    if description2:
        sl.description2 = description2

    return _create_and_link_asset(
        c, customer_id, campaign_id, op,
        c.enums.AssetFieldTypeEnum.SITELINK,
    )


@mcp.tool()
def google_ads_create_structured_snippet(
    customer_id: str,
    campaign_id: str,
    header: str,
    values: list[str],
) -> dict[str, Any]:
    """Cria um Snippet Estruturado e vincula a uma campanha.

    Args:
        customer_id: ID da conta.
        campaign_id: ID numérico da campanha.
        header: Cabeçalho predefinido. Valores aceitos em PT-BR:
            "Marcas", "Cursos", "Destinos", "Hotéis", "Modelos", "Produtos",
            "Regiões", "Serviços", "Estilos", "Tipos".
        values: Lista de itens (mínimo 3, máximo 10, máx 25 chars cada).
    """
    if len(values) < 3:
        return {"error": "Mínimo de 3 valores obrigatório."}

    c = _client(customer_id)
    op = c.get_type("AssetOperation")
    ss = op.create.structured_snippet_asset
    ss.header = header
    ss.values.extend(values)

    return _create_and_link_asset(
        c, customer_id, campaign_id, op,
        c.enums.AssetFieldTypeEnum.STRUCTURED_SNIPPET,
    )


@mcp.tool()
def google_ads_create_call_asset(
    customer_id: str,
    campaign_id: str,
    phone_number: str,
    country_code: str = "BR",
) -> dict[str, Any]:
    """Cria um recurso de Chamada (Call) e vincula a uma campanha.

    Args:
        customer_id: ID da conta.
        campaign_id: ID numérico da campanha.
        phone_number: Número de telefone (ex: "+5511999999999").
        country_code: Código do país ISO (padrão: "BR").
    """
    c = _client(customer_id)
    op = c.get_type("AssetOperation")
    call = op.create.call_asset
    call.phone_number = phone_number
    call.country_code = country_code

    return _create_and_link_asset(
        c, customer_id, campaign_id, op,
        c.enums.AssetFieldTypeEnum.CALL,
    )


@mcp.tool()
def google_ads_toggle_campaign_asset(
    customer_id: str,
    campaign_asset_resource_name: str,
    action: str,
) -> dict[str, Any]:
    """Ativa ou pausa um recurso de anúncio vinculado a uma campanha.

    Use google_ads_list_campaign_assets para obter o campaign_asset_resource_name.

    Args:
        customer_id: ID da conta.
        campaign_asset_resource_name: Resource name do vínculo (ex: customers/.../campaignAssets/...).
        action: "activate" para ativar ou "pause" para pausar.
    """
    action = action.lower().strip()
    if action not in ("activate", "pause"):
        return {"error": "action deve ser 'activate' ou 'pause'."}

    c = _client(customer_id)
    svc = c.get_service("CampaignAssetService")
    op = c.get_type("CampaignAssetOperation")
    op.update.resource_name = campaign_asset_resource_name
    op.update.status = (
        c.enums.AssetLinkStatusEnum.ENABLED
        if action == "activate"
        else c.enums.AssetLinkStatusEnum.PAUSED
    )
    op.update_mask.paths.append("status")
    try:
        resp = svc.mutate_campaign_assets(customer_id=str(customer_id), operations=[op])
        return {
            "resource_name": resp.results[0].resource_name,
            "status": "ENABLED" if action == "activate" else "PAUSED",
        }
    except GoogleAdsException as exc:
        return {"error": _ga_err(exc)}


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    mcp.run()
