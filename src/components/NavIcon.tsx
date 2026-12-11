import type { NavKey } from "@/lib/roadmap";

const PATHS: Record<NavKey, string> = {
  dashboard: "M3 10.5 12 3l9 7.5V21a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1V10.5Z",
  calendar:
    "M6 2v3m12-3v3M3 9h18M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z",
  tasks: "m4 12 4 4L20 4M4 6h6M4 18h6",
  projects: "M3 7h7l2 2h9v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z",
  assets: "M6 3h9l4 4v14H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm8 0v5h5M8 13h8M8 17h6",
  onedrive: "M7.5 18H18a4 4 0 0 0 .5-7.97A6.5 6.5 0 0 0 6.2 8.2 4.5 4.5 0 0 0 7.5 18Z",
  notifications: "M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9ZM10 21h4",
  activity: "M4 19V9m5 10V5m6 14v-7m5 7V3",
  usersRoles:
    "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm13 10v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75",
  settings:
    "M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Zm8.5-3.5a7 7 0 0 0-.1-1l2-1.55-2-3.46-2.45 1a8 8 0 0 0-1.73-1L15.85 3h-4l-.37 2.99a8 8 0 0 0-1.73 1l-2.45-1-2 3.46L7.3 11a7 7 0 0 0 0 2l-2 1.55 2 3.46 2.45-1a8 8 0 0 0 1.73 1l.37 2.99h4l.37-2.99a8 8 0 0 0 1.73-1l2.45 1 2-3.46L20.4 13a7 7 0 0 0 .1-1Z",
  profile: "M20 21a8 8 0 0 0-16 0m8-10a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z",
};

export function NavIcon({ name }: { name: NavKey }) {
  return (
    <svg
      aria-hidden="true"
      className="size-5 shrink-0"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
