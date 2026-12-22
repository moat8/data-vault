/** The window's drag region, with a Back button on Settings. */
export function TopBar({
  screen,
  onBack,
}: {
  screen: "vaults" | "settings";
  onBack: () => void;
}) {
  return (
    <div className="topbar">
      <button type="button" id="back" className="back" hidden={screen !== "settings"} onClick={onBack}>
        Vaults
      </button>
    </div>
  );
}
