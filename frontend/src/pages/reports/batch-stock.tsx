import { useTranslation } from "react-i18next";
import { usePageTitle } from "@/lib/use-page-title";
import { StockDetailView } from "@/components/stock/stock-detail-view";

/** Where stock is, in one view: item × warehouse × storage location × batch,
 *  with expiry, consignment ownership, serial numbers, and movement drilldown. */
export default function BatchStockPage() {
  const { t } = useTranslation();
  usePageTitle(t("titles.stock-detail", { defaultValue: "Stock by Location & Batch" }));
  return <StockDetailView syncUrl />;
}
