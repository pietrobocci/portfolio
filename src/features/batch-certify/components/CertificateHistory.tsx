"use client";

// Certificate history — built entirely from EVENTS, not storage.
//
// Why events? A Solidity mapping cannot be iterated: storage answers "give me
// batch X" but not "list everything". Events are the standard answer: every
// issue() and revoke() emitted a log, logs live forever in the chain's
// history, and reading them is free. Same idea as a GMP logbook: current
// state in storage, full history in the events.
//
// Two moving parts:
//   useQuery              — fetches and caches the log history
//   useWatchContractEvent — subscribes to NEW events; on arrival it just
//                           invalidates the cache and TanStack Query
//                           refetches, so the table updates live.
import { useEffect } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { usePublicClient, useWatchContractEvent } from "wagmi";

import { formatDateTime, shortenAddress } from "../lib/format";
import { QC_LABELS } from "../lib/qc";
import {
  readHistory,
  type HistoryReader,
  type HistoryRow,
} from "../lib/scanHistory";
import { useContract } from "../lib/useContract";

const HISTORY_KEY = ["certificate-history"];

export function CertificateHistory() {
  const { chainId, address: contractAddress, abi, fromBlock } = useContract();
  // chainId passed explicitly: the history must not depend on which chain
  // a connected wallet happens to be on.
  const client = usePublicClient({ chainId });
  const queryClient = useQueryClient();

  const {
    data: rows,
    isLoading,
    error,
  } = useQuery({
    // chainId in the cache key: each network keeps its own history.
    queryKey: [...HISTORY_KEY, chainId],
    enabled: Boolean(client && contractAddress),
    // One retry, not TanStack's default three: a failing RPC should surface
    // as a visible error in seconds, not after a silent back-off.
    retry: 1,
    queryFn: async (): Promise<HistoryRow[]> => {
      if (!client || !contractAddress) return [];

      // The scan itself lives in lib/scanHistory, which the scheduled health
      // probe runs too. Only the chain access differs: wagmi's client here,
      // a standalone viem client there. Keeping one implementation means the
      // monitor watches the code this page runs, not a copy of it.
      const reader: HistoryReader = {
        getBlockNumber: () => client.getBlockNumber(),
        getEvents: (eventName, range) =>
          client.getContractEvents({
            address: contractAddress,
            abi,
            eventName,
            ...range,
          }),
        getBlockTimestamp: async (blockNumber) =>
          (await client.getBlock({ blockNumber })).timestamp,
      };

      return readHistory(reader, fromBlock);
    },
  });

  // The page shows a short sentence; the real error goes to the console,
  // where a developer (or a curious visitor) can see which endpoint failed.
  useEffect(() => {
    if (error) console.error("Certificate history:", error);
  }, [error]);

  // Live updates: when a new event lands, drop the cache and refetch.
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: HISTORY_KEY });

  useWatchContractEvent({
    address: contractAddress,
    abi,
    eventName: "CertificateIssued",
    onLogs: refresh,
  });
  useWatchContractEvent({
    address: contractAddress,
    abi,
    eventName: "CertificateRevoked",
    onLogs: refresh,
  });

  return (
    <section className="rounded-lg border border-border bg-surface p-6">
      <h3 className="text-lg font-semibold tracking-tight">
        Certificate history
      </h3>
      <p className="mt-1 text-sm leading-relaxed text-muted">
        Reconstructed from on-chain events — the audit trail nobody can edit.
        Revoked certificates stay visible, as they should.
      </p>

      {isLoading ? <p className="mt-4 text-sm text-muted">Loading events…</p> : null}
      {error ? (
        // The raw RPC error is a wall of JSON naming an endpoint and a block
        // range: useful in the console, meaningless on the page. The chain
        // itself is fine either way — verification above reads storage, not
        // logs — so say that instead of alarming the visitor.
        <p
          className="mt-4 text-sm break-words text-red-600 dark:text-red-400"
          role="alert"
        >
          The public endpoint did not return the event history. Verification
          above still works: it reads the contract directly. Details are in the
          browser console.
        </p>
      ) : null}
      {rows && rows.length === 0 ? (
        <p className="mt-4 text-sm text-muted">No certificates issued yet.</p>
      ) : null}

      {rows && rows.length > 0 ? (
        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-xs uppercase tracking-wide text-muted">
              <tr>
                <th className="py-2 pr-4 font-medium">Batch ID</th>
                <th className="py-2 pr-4 font-medium">QC</th>
                <th className="py-2 pr-4 font-medium">Issued</th>
                <th className="py-2 pr-4 font-medium">Issuer</th>
                <th className="py-2 font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr className="border-t border-border" key={row.batchId}>
                  <td className="py-2 pr-4 font-medium">{row.batchId}</td>
                  <td className="py-2 pr-4">
                    {QC_LABELS[row.result] ?? row.result}
                  </td>
                  <td className="py-2 pr-4 whitespace-nowrap">
                    {formatDateTime(row.issuedAt)}
                  </td>
                  <td className="py-2 pr-4 font-mono text-xs">
                    {shortenAddress(row.issuer)}
                  </td>
                  <td className="py-2">
                    {row.revoked ? (
                      <span className="text-red-600 dark:text-red-400">
                        Revoked
                        {row.revokeReason ? `: ${row.revokeReason}` : ""}
                      </span>
                    ) : (
                      <span className="text-emerald-700 dark:text-emerald-400">
                        Active
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}
