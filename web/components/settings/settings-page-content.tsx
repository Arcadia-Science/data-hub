/**
 * The body of a settings page: its header, then each section, 32 px apart.
 * The settings layout sets the column's width, so pages don't.
 */
export function SettingsPageContent({
  children,
}: {
  children: React.ReactNode;
}) {
  return <div className="flex flex-col gap-8">{children}</div>;
}
