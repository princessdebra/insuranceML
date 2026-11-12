import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, ReferenceArea, ReferenceLine } from "recharts";
import { PhysicsReconstruction } from "./types";

// Marine Cargo's "visual reconstruction" -- real temperature-log readings
// plotted against the commodity's safe range, with genuine sustained
// excursions shaded. Nothing physically moves in a temperature-excursion
// claim, so a motion animation here would be fabricated; this chart is the
// actual sensor data cargo_thermal_reconstruction.py's verdict was computed
// from, not a re-derived or invented shape.

function formatTime(ts: string) {
  const d = new Date(ts.replace(" ", "T"));
  if (Number.isNaN(d.getTime())) return ts;
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export default function CargoTemperatureChart({ physics }: { physics: PhysicsReconstruction }) {
  const chart = physics.temperature_chart;

  if (!chart || chart.readings.length === 0) {
    return (
      <div className="rounded-2xl border border-dashed border-border bg-muted/20 p-8 text-center">
        <span className="material-symbols-outlined text-3xl text-muted-foreground mb-2">thermostat</span>
        <p className="text-sm font-bold text-foreground">No temperature log available.</p>
        <p className="text-xs text-muted-foreground mt-1">
          The claimed temperature damage could not be independently verified without an uploaded reefer/logger CSV.
        </p>
      </div>
    );
  }

  const data = chart.readings.map((r) => ({ ...r, label: formatTime(r.timestamp) }));
  const temps = data.map((d) => d.temperature_c);
  const dataMin = Math.min(...temps);
  const dataMax = Math.max(...temps);
  const padding = Math.max(2, (dataMax - dataMin) * 0.15);
  const yMin = Math.min(dataMin - padding, (chart.safe_min_c ?? dataMin) - padding);
  const yMax = Math.max(dataMax + padding, (chart.safe_max_c ?? dataMax) + padding);

  const verdictColor = physics.physics_verdict === "CONSISTENT" ? "text-primary"
    : physics.physics_verdict === "INCONSISTENT" ? "text-destructive" : "text-amber-600";

  return (
    <div className="rounded-2xl border border-border bg-card shadow-sm p-4 space-y-3">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <p className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">Temperature Reconstruction</p>
          <p className="text-xs text-muted-foreground mt-0.5">Commodity: {chart.commodity}</p>
        </div>
        <p className={`text-sm font-bold ${verdictColor}`}>{physics.physics_verdict || "—"}</p>
      </div>

      <div className="h-64 w-full">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={data} margin={{ top: 8, right: 16, bottom: 8, left: 0 }}>
            <CartesianGrid strokeDasharray="3 3" opacity={0.3} />
            {chart.safe_min_c != null && chart.safe_max_c != null && (
              <ReferenceArea y1={chart.safe_min_c} y2={chart.safe_max_c} fill="#1a7431" fillOpacity={0.08} />
            )}
            {chart.excursion_windows.map((w, i) => {
              const startIdx = data.findIndex((d) => d.timestamp === w.start);
              const endIdx = data.findIndex((d) => d.timestamp === w.end);
              if (startIdx === -1 || endIdx === -1) return null;
              return (
                <ReferenceArea
                  key={i}
                  x1={data[startIdx].label}
                  x2={data[endIdx].label}
                  fill="#a3242a"
                  fillOpacity={0.12}
                  ifOverflow="extendDomain"
                />
              );
            })}
            {chart.safe_min_c != null && <ReferenceLine y={chart.safe_min_c} stroke="#1a7431" strokeDasharray="4 4" strokeOpacity={0.5} />}
            {chart.safe_max_c != null && <ReferenceLine y={chart.safe_max_c} stroke="#1a7431" strokeDasharray="4 4" strokeOpacity={0.5} />}
            <XAxis dataKey="label" tick={{ fontSize: 10 }} minTickGap={30} />
            <YAxis domain={[yMin, yMax]} tick={{ fontSize: 10 }} unit="°C" width={50} />
            <Tooltip
              formatter={(value: number) => [`${value}°C`, "Temperature"]}
              labelFormatter={(label) => `${label}`}
              contentStyle={{ fontSize: 12, borderRadius: 8 }}
            />
            <Line type="monotone" dataKey="temperature_c" stroke="#c1440e" strokeWidth={2} dot={{ r: 2 }} activeDot={{ r: 4 }} />
          </LineChart>
        </ResponsiveContainer>
      </div>

      <div className="flex items-center gap-4 text-[10px] text-muted-foreground flex-wrap">
        {chart.safe_min_c != null && chart.safe_max_c != null && (
          <span className="flex items-center gap-1.5">
            <span className="inline-block size-2.5 rounded-sm bg-[#1a7431]/20 border border-[#1a7431]/40" />
            Safe range ({chart.safe_min_c}°C&ndash;{chart.safe_max_c}°C)
          </span>
        )}
        {chart.excursion_windows.length > 0 && (
          <span className="flex items-center gap-1.5">
            <span className="inline-block size-2.5 rounded-sm bg-[#a3242a]/20 border border-[#a3242a]/40" />
            {chart.excursion_windows.length} excursion window{chart.excursion_windows.length > 1 ? "s" : ""} outside safe range
          </span>
        )}
      </div>

      {physics.verdict_reason && (
        <p className="text-xs text-muted-foreground pt-2 border-t border-border">{physics.verdict_reason}</p>
      )}
    </div>
  );
}
