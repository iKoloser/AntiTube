"use client";

import { useEffect, useState } from "react";
import AppUpdatePanel from "../desktop/AppUpdate";
import SetupPanel from "../desktop/SetupPanel";
import { isDesktop, isMobileApp } from "../runtime";
import AppSettings from "./AppSettings";
import Appearance from "./Appearance";
import DownloadFolder from "./DownloadFolder";
import { MobileServer, RemoteAccess } from "./RemoteAccess";

export default function ToolsPage() {
  const [mobile, setMobile] = useState(false);
  useEffect(() => setMobile(isMobileApp()), []);

  return <>
    <main className="page tools-shell">
      <div className="view-head"><div><p className="kicker">// sistema</p><h1>Ajustes</h1></div></div>
      {isDesktop && mobile
        ? <>
            <MobileServer />
            <Appearance />
          </>
        : isDesktop
        ? <>
            <AppUpdatePanel />
            <Appearance />
            <AppSettings />
            <DownloadFolder />
            <RemoteAccess />
            <SetupPanel compact />
          </>
        : <div className="notice">Esta página solo está disponible en la versión de escritorio.</div>}
    </main>
  </>;
}
