// Settings › Translation: on / off, the target language, and the translation model.
import { useEffect, useState } from "react";
import { t } from "../../i18n";
import { modelPurpose, modelSummary, type ModelPurposeBody } from "../../lib/model-config";
import { managerOf, useRoster } from "../../lib/managers";
import { otherManager, useChosenManager } from "../../lib/manager-choice";
import { LANGUAGES, setTranslatePrefs, useTranslatePrefs } from "../../lib/translate";
import { cx } from "../../ui/atoms";
import { Icon } from "../../ui/icons";
import { Group, Row, Switch } from "./SettingsParts";

const controlClass = "h-8 rounded-control bg-field px-2.5 text-[12.5px] text-ink shadow-inset-field outline-none focus:shadow-[inset_0_0_0_1px_var(--accent)]";

export function TranslationSettings({ onConfigure }: { onConfigure: () => void }) {
  const prefs = useTranslatePrefs();
  const [model, setModel] = useState<ModelPurposeBody | null>(null);
  // The model shown is the default assistant's (the request names none). Its row opens Models, which edits the current
  // assistant's: with another assistant current the row doesn't go there, and says whose model it is.
  const roster = useRoster();
  const other = otherManager(useChosenManager() ?? undefined);
  const defaultName = other ? managerOf(roster, roster?.default ?? "")?.name ?? "" : "";

  useEffect(() => {
    modelPurpose("translate").then(setModel, () => {});
  }, []);

  return (
    <>
      <h2 className="mb-3 px-1 text-[15px] font-semibold text-ink">{t("settings-nav.tab_translate")}</h2>
      <Group footer={other ? `${t("settings-translationsettings.footer")} ${t("settings-translationsettings.model_default_note", { name: defaultName })}` : t("settings-translationsettings.footer")}>
        <Row label={<span className="flex items-center gap-2"><Icon name="translate" size={14} className="text-ink-3" />{t("settings-translationsettings.auto")}</span>} anchor="translate-auto">
          <Switch on={prefs.enabled} onChange={(on) => setTranslatePrefs({ enabled: on })} label={t("settings-translationsettings.auto")} />
        </Row>
        <Row label={t("settings-translationsettings.model")} anchor="translate-model" hint={model ? modelSummary(model.purpose, model.providers) : undefined} onClick={other ? undefined : onConfigure} />
      </Group>
      {prefs.enabled && (
        <Group>
          <Row label={t("settings-translationsettings.target")}>
            <select value={prefs.target} onChange={(e) => setTranslatePrefs({ target: e.target.value })} className={cx(controlClass, "min-w-[140px]")} aria-label={t("settings-translationsettings.target")}>
              {LANGUAGES.map((l) => <option key={l.code} value={l.code}>{l.name}</option>)}
            </select>
          </Row>
        </Group>
      )}
      <p className="mb-6 px-1 text-[11.5px] leading-relaxed text-ink-3">
        {t("settings-translationsettings.local_note")}
      </p>
    </>
  );
}
