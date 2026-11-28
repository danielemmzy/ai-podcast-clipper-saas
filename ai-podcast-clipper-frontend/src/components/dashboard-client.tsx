"use client";

import type { Clip } from "@prisma/client";
import Link from "next/link";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";

import { SourceIntake } from "./source-intake";
import { ClipDisplay } from "./clip-display";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "./ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "./ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";

interface SourceRow {
  id: string;
  kind: string;
  status: string;
  title: string | null;
  durationSec: number | null;
  createdAt: Date;
}

function formatDuration(seconds: number | null): string {
  if (seconds === null) return "—";
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${minutes}:${String(secs).padStart(2, "0")}`;
}

function SourceStatusBadge({ status }: { status: string }) {
  switch (status) {
    case "READY":
      return <Badge variant="secondary">Ready</Badge>;
    case "FAILED":
      return <Badge variant="destructive">Failed</Badge>;
    case "PAUSED_QUOTA":
      return <Badge variant="destructive">Paused (quota)</Badge>;
    case "PAUSED_APPROVAL":
      return <Badge variant="outline">Awaiting approval</Badge>;
    case "SCANNING":
      return <Badge variant="outline">Scanning</Badge>;
    case "REVIEW":
      return <Badge variant="outline">In review</Badge>;
    case "RENDERING":
      return <Badge variant="outline">Rendering</Badge>;
    case "DONE":
      return <Badge variant="secondary">Done</Badge>;
    case "PROBING":
      return <Badge variant="outline">Probing</Badge>;
    default:
      return <Badge variant="outline">Created</Badge>;
  }
}

const KIND_LABEL: Record<string, string> = {
  UPLOAD: "Upload",
  YOUTUBE: "YouTube",
  TWITCH: "Twitch",
};

export function DashboardClient({
  uploadedFiles,
  sources,
  clips,
}: {
  uploadedFiles: {
    id: string;
    s3Key: string;
    filename: string;
    status: string;
    clipsCount: number;
    createdAt: Date;
  }[];
  sources: SourceRow[];
  clips: Clip[];
}) {
  const [refreshing, setRefreshing] = useState(false);
  const router = useRouter();

  const handleRefresh = async () => {
    setRefreshing(true);
    router.refresh();
    setTimeout(() => setRefreshing(false), 600);
  };

  return (
    <div className="mx-auto flex max-w-5xl flex-col space-y-6 px-4 py-8">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            Podcast Clipper
          </h1>
          <p className="text-muted-foreground">
            Add a recording, review ranked candidates, then render only what you
            approve
          </p>
        </div>
        <Link href="/dashboard/billing">
          <Button>Buy Credits</Button>
        </Link>
      </div>

      <Tabs defaultValue="upload">
        <TabsList>
          <TabsTrigger value="upload">Sources</TabsTrigger>
          <TabsTrigger value="my-clips">My Clips</TabsTrigger>
        </TabsList>

        <TabsContent value="upload">
          <Card>
            <CardHeader>
              <CardTitle>Add a source</CardTitle>
              <CardDescription>
                Upload a recording you have the rights to. The backend verifies
                the stored object before the source is marked ready.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <SourceIntake />

              {sources.length > 0 && (
                <div className="pt-6">
                  <div className="mb-2 flex items-center justify-between">
                    <h3 className="text-md font-medium">Your sources</h3>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={handleRefresh}
                      disabled={refreshing}
                    >
                      {refreshing && (
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      )}
                      Refresh
                    </Button>
                  </div>
                  <div className="max-h-[320px] overflow-auto rounded-md border">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Source</TableHead>
                          <TableHead>Type</TableHead>
                          <TableHead>Duration</TableHead>
                          <TableHead>Status</TableHead>
                          <TableHead>Added</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {sources.map((source) => (
                          <TableRow key={source.id}>
                            <TableCell className="max-w-xs truncate font-medium">
                              <Link
                                href={`/dashboard/sources/${source.id}`}
                                className="hover:underline"
                              >
                                {source.title ?? source.id}
                              </Link>
                            </TableCell>
                            <TableCell className="text-muted-foreground text-sm">
                              {KIND_LABEL[source.kind] ?? source.kind}
                            </TableCell>
                            <TableCell className="text-muted-foreground text-sm">
                              {formatDuration(source.durationSec)}
                            </TableCell>
                            <TableCell>
                              <SourceStatusBadge status={source.status} />
                            </TableCell>
                            <TableCell className="text-muted-foreground text-sm">
                              {new Date(source.createdAt).toLocaleDateString()}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                </div>
              )}

              {uploadedFiles.length > 0 && (
                <div className="pt-6">
                  <div className="mb-2 flex items-center justify-between">
                    <div>
                      <h3 className="text-md font-medium">Legacy uploads</h3>
                      <p className="text-muted-foreground text-xs">
                        Files processed by the previous pipeline. New uploads
                        appear under “Your sources”.
                      </p>
                    </div>
                  </div>
                  <div className="max-h-[240px] overflow-auto rounded-md border">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>File</TableHead>
                          <TableHead>Uploaded</TableHead>
                          <TableHead>Status</TableHead>
                          <TableHead>Clips created</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {uploadedFiles.map((item) => (
                          <TableRow key={item.id}>
                            <TableCell className="max-w-xs truncate font-medium">
                              {item.filename}
                            </TableCell>
                            <TableCell className="text-muted-foreground text-sm">
                              {new Date(item.createdAt).toLocaleDateString()}
                            </TableCell>
                            <TableCell>
                              {item.status === "queued" && (
                                <Badge variant="outline">Queued</Badge>
                              )}
                              {item.status === "processing" && (
                                <Badge variant="outline">Processing</Badge>
                              )}
                              {item.status === "processed" && (
                                <Badge variant="outline">Processed</Badge>
                              )}
                              {item.status === "no credits" && (
                                <Badge variant="destructive">No credits</Badge>
                              )}
                              {item.status === "failed" && (
                                <Badge variant="destructive">Failed</Badge>
                              )}
                            </TableCell>
                            <TableCell>
                              {item.clipsCount > 0 ? (
                                <span>
                                  {item.clipsCount} clip
                                  {item.clipsCount !== 1 ? "s" : ""}
                                </span>
                              ) : (
                                <span className="text-muted-foreground">
                                  No clips yet
                                </span>
                              )}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="my-clips">
          <Card>
            <CardHeader>
              <CardTitle>My Clips</CardTitle>
              <CardDescription>
                View and manage your generated clips here. Processing may take a
                few minutes.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <ClipDisplay clips={clips} />
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}
