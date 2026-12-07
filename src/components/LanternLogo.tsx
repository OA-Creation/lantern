interface LanternLogoProps {
  size?: number;
  className?: string;
}

/** The app icon (head-only crop of the portrait). The two files are the
 *  same picture today; the pair stays so a theme can have its own.
 *  Both files come from `scripts/build-app-icons.mjs`. */
export default function LanternLogo({ size = 32, className = "" }: LanternLogoProps) {
  return (
    <>
      <img
        src="/app-icon.png"
        alt=""
        width={size}
        height={size}
        className={`${className} dark:hidden!`}
        aria-hidden="true"
      />
      <img
        src="/app-icon-dark.png"
        alt=""
        width={size}
        height={size}
        className={`${className} hidden! dark:block!`}
        aria-hidden="true"
      />
    </>
  );
}
