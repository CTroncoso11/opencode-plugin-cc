# Security

## Supported versions

Only the latest release gets security fixes.

## Report a vulnerability

Do not report it in a public issue or pull request. On GitHub, open the
**Security** tab of this repository and choose **Report a vulnerability**. Give
the version, the operating system, the steps and what an attacker can do.

## What matters most

This plugin starts agents that can edit files and run commands. These are
vulnerabilities:

- text from a repository, an issue or a model that runs a command on its own
  through the plugin;
- a job that writes outside its folder or past a protected path;
- a secret or a key that the plugin prints, logs or sends when its checks say it
  does not;
- a way for another user of the machine to read or control the jobs.

What an OpenCode agent does within the permissions you gave it is not.
