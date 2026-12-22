import { useEffect, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import type { DashboardDeviceWire, MintSetupCodeRequestWire, ReplaceDeviceScopeResponseWire } from "@moat8/contract";
import { connectionsQueryOptions, devicesQueryOptions, useReplaceDeviceScope } from "../dashboard/queries.js";
import { useStepUp } from "../session/step-up.js";
import { copy } from "../copy.js";
import { PageHeader } from "../ui/PageHeader.js";
import { Panel } from "../ui/Card.js";
import { ScreenFailure } from "../ui/Failure.js";
import { Skeleton } from "../ui/Skeleton.js";
import { ScopeChoice } from "./setup-code.js";
import { scopeLines } from "./devices.js";
import { StepUpFirst, useStepUpFirst } from "./step-up-first.js";

export function DeviceScopeScreen({ deviceId }: { readonly deviceId: string }) {
  const devices = useQuery(devicesQueryOptions());
  const device = devices.data?.devices.find(d => d.id.toLowerCase() === deviceId.toLowerCase());
  if (!devices.data) {
    return devices.isError
      ? <ScreenFailure error={devices.error} onRetry={() => void devices.refetch()} />
      : <Skeleton rows={3} />;
  }
  if (!device || device.revoked_at !== null || device.kind !== "standard") {
    return <p>{copy.deviceScope.unavailable} <Link to="/devices">{copy.deviceScope.done}</Link></p>;
  }
  return <DeviceScopeEditor device={device} />;
}

function DeviceScopeEditor({ device }: { readonly device: DashboardDeviceWire }) {
  // Capture once: background compatibility/scope refreshes must not replace the open draft.
  const [initial] = useState(device);
  const [saved, setSaved] = useState<ReplaceDeviceScopeResponseWire | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const [resumed, setResumed] = useState(false);
  const first = useStepUpFirst();
  const stepUp = useStepUp();
  const write = useReplaceDeviceScope();
  const navigate = useNavigate();
  const connections = useQuery({ ...connectionsQueryOptions(), refetchInterval: false });

  useEffect(() => {
    if (stepUp.claimResumed("edit-device-scope")) setResumed(true);
  }, [stepUp]);

  async function save(request: MintSetupCodeRequestWire) {
    setFailure(null);
    try {
      setSaved(await write.mutateAsync({
        deviceId: initial.id,
        scope: { sources: request.sources, file_filters: request.file_filters },
      }));
    } catch (error) {
      if (!stepUp.offer(error, "edit-device-scope")) setFailure(error);
    }
  }

  return (
    <>
      <PageHeader title={copy.deviceScope.title} lede={copy.deviceScope.lede(initial.name)} />
      {!initial.scope_edit_supported ? (
        <p>{copy.deviceScope.unavailable}</p>
      ) : saved ? (
        <Panel>
          <p role="status">{copy.deviceScope.saved}</p>
          {saved.sources === "all" ? <p>{copy.devices.readsAll}</p> : (
            scopeLines(saved.sources, saved.file_filters, connections.data?.connections ?? [])
              .map((line, index) => <p key={index}>{line}</p>)
          )}
        </Panel>
      ) : first.needed ? (
        <StepUpFirst intent="edit-device-scope" />
      ) : (
        <>
          <p>{copy.deviceScope.removal}</p>
          {resumed ? <p>{copy.stepUp.resumed}</p> : null}
          <ScopeChoice
            initialScope={{ sources: initial.sources, file_filters: initial.file_filters }}
            pending={write.isPending}
            failure={failure}
            onCreate={request => void save(request)}
            createLabel={copy.deviceScope.save}
            onCancel={() => void navigate({ to: "/devices" })}
          />
        </>
      )}
      <Link to="/devices">{copy.deviceScope.done}</Link>
    </>
  );
}
