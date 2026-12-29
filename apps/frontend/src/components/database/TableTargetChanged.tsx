import { useState } from "react";
import { useI18n } from "../../i18n";

export function TableTargetChanged({ previous, layoutChanged, saving, onDiscard }: {
  previous: string;
  layoutChanged?: boolean;
  saving: boolean;
  onDiscard: () => void;
}) {
  const { t } = useI18n();
  const [confirm, setConfirm] = useState(false);
  return (
    <div className="table-data-feedback">
      <p role="alert">{t(layoutChanged ? "tableData.layoutChanged" : "tableData.targetChanged", { value0: previous })}</p>
      {confirm ? <>
        <button type="button" onClick={() => setConfirm(false)}>{t("tableData.keepDraft")}</button>
        <button type="button" disabled={saving} onClick={onDiscard}>{t("tableData.confirmDiscard")}</button>
      </> : <button type="button" disabled={saving} onClick={() => setConfirm(true)}>{t("tableData.discard")}</button>}
    </div>
  );
}
