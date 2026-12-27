import { useState } from "react";
import { Tab, TabList, TabPanel, Tabs } from "react-aria-components";
import { setup, validHttps, type SetupFields } from "./setup";
const initial: SetupFields = {
  root: "",
  repository: "",
  state: "",
  program: "",
  port: "8000",
  reach: "local",
  host: "",
  publicBase: "",
  authorizationServer: "",
};
const fields = {
  root: "Folder with your repositories",
  repository: "Default repository",
  state: "State folder",
  program: "Program",
  port: "Port",
  host: "Network hostname",
  publicBase: "Public HTTPS origin",
  authorizationServer: "HTTPS authorization server",
} as const;
export function SetupPage({
  entry,
  onEntry,
}: {
  entry: string;
  onEntry: (entry: string) => void;
}) {
  const [values, setValues] = useState(initial);
  const [message, setMessage] = useState("");
  const errors: Partial<Record<keyof SetupFields, string>> = {};
  for (const key of ["root", "repository", "state", "program"] as const) {
    if (
      !values[key].startsWith("/") ||
      /[\x00-\x1f\x7f]/.test(values[key]) ||
      values[key].split("/").some((part) => part === "." || part === "..")
    )
      errors[key] =
        "Enter an absolute path without dot segments or control characters.";
  }
  if (/[,=:]/.test(values.root) || values.root.trim() !== values.root)
    errors.root = "Avoid root-list separators or surrounding whitespace.";
  const root = values.root.replace(/\/+$/, "") || "/";
  if (
    !errors.repository &&
    !errors.root &&
    values.repository !== root &&
    !values.repository.startsWith(root === "/" ? "/" : root + "/")
  )
    errors.repository = "The repository must be inside the folder.";
  if (
    !/^\d+$/.test(values.port) ||
    Number(values.port) < 1 ||
    Number(values.port) > 65535
  )
    errors.port = "Enter an integer from 1 to 65535.";
  if (
    values.reach === "network" &&
    !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(values.host)
  )
    errors.host = "Enter a network hostname or IPv4 address.";
  if (values.reach === "network" && !validHttps(values.publicBase, true))
    errors.publicBase = "Enter a public HTTPS origin for MCP metadata.";
  if (
    values.reach === "network" &&
    !validHttps(values.authorizationServer, false)
  )
    errors.authorizationServer = "Enter an HTTPS authorization server URL.";
  let outputs: Record<string, string> = {};
  if (!Object.keys(errors).length) outputs = setup(values);
  return (
    <>
      <header>
        <h1>Setup</h1>
        <p className="mute">
          Fill in your folders and copy the result. Nothing you type leaves this
          page.
        </p>
      </header>
      <div className="two">
        <section className="panel form" aria-label="Configuration">
          {Object.entries(fields)
            .filter(
              ([key]) =>
                !["host", "publicBase", "authorizationServer"].includes(key) ||
                values.reach === "network",
            )
            .map(([key, label]) => {
              const name = key as keyof SetupFields;
              return (
                <div className="field" key={name}>
                  <label htmlFor={`setup-${name}`}>{label}</label>
                  <input
                    id={`setup-${name}`}
                    className="in mono"
                    value={values[name]}
                    aria-invalid={Boolean(errors[name])}
                    aria-describedby={
                      errors[name] ? `${name}-error` : undefined
                    }
                    onChange={(e) =>
                      setValues({ ...values, [name]: e.target.value })
                    }
                  />
                  {errors[name] && (
                    <small id={`${name}-error`} className="error">
                      {errors[name]}
                    </small>
                  )}
                </div>
              );
            })}
          <fieldset>
            <legend>Reachable from</legend>
            {[
              ["local", "This computer"],
              ["network", "My network"],
            ].map(([value, label]) => (
              <label className="radio" key={value}>
                <input
                  type="radio"
                  name="reach"
                  checked={values.reach === value}
                  onChange={() => setValues({ ...values, reach: value })}
                />
                {label}
              </label>
            ))}
          </fieldset>
          {values.reach === "network" && (
            <p className="note">
              HTTP is unencrypted. Use a trusted network and replace the token
              placeholder with a random secret.
            </p>
          )}
        </section>
        <section className="panel" aria-label="Generated configuration">
          {Object.keys(outputs).length ? (
            <Tabs
              selectedKey={
                Object.hasOwn(outputs, entry) ? entry : Object.keys(outputs)[0]
              }
              onSelectionChange={(key) => onEntry(String(key))}
            >
              <TabList className="tools" aria-label="Output format">
                {Object.keys(outputs).map((name) => (
                  <Tab className="btn" key={name} id={name}>
                    {name}
                  </Tab>
                ))}
              </TabList>
              {Object.entries(outputs).map(([name, value]) => (
                <TabPanel className="read" key={name} id={name}>
                  <pre>{value}</pre>
                  <button
                    className="btn pri"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(value);
                        setMessage("Copied " + name + ".");
                      } catch {
                        setMessage(
                          "Copy failed. Select and copy the text instead.",
                        );
                      }
                    }}
                  >
                    Copy {name}
                  </button>
                </TabPanel>
              ))}
            </Tabs>
          ) : (
            <p className="form">Enter valid configuration to see the result.</p>
          )}
          <p role="status">{message}</p>
        </section>
      </div>
    </>
  );
}
