# 0011: One profile per process, with its starting point

Status: Accepted
Date: 2026-12-29

## Context

A profile says which types, states, levels, links and fields adomap uses. The first saved profile became the profile of its project, the default of its process and the default of the collection at once. A change for one project could reach others, and a project could get the profile of another process.

A profile also did not record what the process looked like when it was made. When a type is on the server and not in the profile, adomap could not tell whether a person removed it or the process gained it later.

## Decision

- Each process has one profile. A project uses it, or has its own full copy when it differs. Processes never share a profile. The collection default stays only as the last fallback for old data. This part is built in steps.
- A person saves for this project, for its process, or for a group of projects that share a profile on purpose. This project is the default. A save for one project never changes another: a project without its own profile gets a copy. Only a save for the process sets the process profile. The collection default is written only while the process is not known.
- While a process has no profile, the first detection is for it, also when the project uses the collection default. The process never starts from the profile in use, because that one can belong to another process. A preset or an import is saved for the project only.
- A project that goes back to the process profile keeps its own one saved, and `previous_profile_id` names it.
- A project that moves to another process follows the profile of the new one. If it is pinned to a profile, it keeps that, and the profile names the old process (`Profile.process_template_id`) until a review for the new one is saved. Moving changes no profile and no default. A save names the process that the page knows, and is refused if the project has another one by now. The web extension reads the process at every page load, the desktop app at every refresh. The process id of an XML project never changes, so only the comparison with the starting point shows a change there.
- A project that is new on a process with a profile, while other projects there use another profile, is asked once: the process profile, or a copy. `ProjectEntry.ask_profile` marks it until somebody answers. Only the moment when adomap creates the project's entry sets the mark, so projects from before are never asked.
- The version before the last change is kept, one step back. It is stored together with the profile, in the same document of the web extension or the same file of the desktop app. Only the web extension stores who saved it, and when. It is loaded into the dialog, and only a save brings it back.
- A profile holds its **starting point** (`Profile.starting_point`, type `ProcessShape` in `domain/process.rs`): the process as it was when the profile was made or last reviewed. Like a merge's common ancestor, it lets adomap compare the starting point, the current process and the profile.
- Every reader of a process returns a `ProcessShape`. A part that could not be read is left out, which is not the same as empty, and is not compared.
- Its types and levels hold nothing that a team or a person sets. Levels that a team hides are in it. Bugs are on a level in it only if the process itself puts them on one, because otherwise each team chooses their level. So its levels are read from the backlog configuration without a team. A state that an inherited process hides counts as not there.
- A profile has the levels that a team hides, because it can be for all projects of the process. That the team hides them is a setting of the project (`ProjectOverlay.hidden_types`): it changes what this project shows and loads, and no other project. Detection finds these types and does not write them (`Detection.team_hidden_types`). It takes them from the default team of the project, also when a person chose another team, because the setting is for everybody in the project. If the default team cannot be read, nothing counts as hidden. The level of bugs is also a setting of the team, but a project setting can only hide a type, not place it. So a profile has bugs on the level of the team it was detected with, and a project that differs gets its own profile.
- An XML process is known by the id of the template that created the project, and states without a category in the backlog configuration are left out.
- Projects on one XML template can have different types, states and levels, because an administrator updates each project by itself. They share one profile and one starting point. So while other projects use the profile, the daily check asks an XML project only about what is new, and the starting point only grows. What is gone or different there can be right in another project: nobody is asked, and it stays open. **Detect again** shows it. A project with its own profile, or alone with its profile, is asked about everything.
- The daily check does not ask about a missing level that the default team hides. It stays open for projects whose team shows it.
- It holds the dependency link types that detection found in use between items on the profile's levels, not all that the server offers. They depend on the project. A link type found later is new, because nobody was asked about it. One that is missing now is not gone from the process.
- It also holds all dependency link types that the server offers (`link_types`). These are not compared. With them, a refresh finds a dependency link type that items use and the profile does not know, without a request (`Snapshot.unknown`). States that the profile does not know are found the same way. Their names are compared exactly, and items in them count as not started.
- The daily check reads the process with six GET requests and no query (`discovery::check`), through the project, for both process models. It leaves out the link types in use, because the loaded items show them. Like detection, it takes hidden levels from the default team.
- The daily check runs after a refresh, at most once a day for each project and process, and once more when somebody else changed the starting point. It compares with the saved profile (`processQuestions.ts`, with the comparison of **Detect again**). The day, the last answer and what a person postponed are personal, in the storage of the browser or the app window. The check writes nothing shared. Only an answer changes a profile, and what has no answer stays out of the starting point, so it is asked again. A new level is asked about before the types that would move to it from where a person has them.
- Items keep a state that the process no longer lists. Somebody who is asked about it answers for everybody who uses the profile, so the answer is in the starting point too (`unlisted_states`). So is the answer that an own profile keeps the old process after a move (`declined:process` in `fields`).
- The answer that a project shows a level although its team hides it is a setting of the project (`ProjectEntry.shown_types`). To hide the level later is a newer answer and removes it.
- A level is matched by its server id (`Level.id`), then by name. Between the starting point and the current process, shared types come third. A profile's levels are matched by shared types only when there is no starting point, because a person can move types. A project and a process may name the same level with different ids, so a different id alone does not make a level new.
- Only a review moves the starting point. Editing, copying, exporting and importing a profile keep it. **Detect again** is a review: it lists every difference, and the starting point moves when the profile is saved.
- All new fields are optional and the profile format stays 2. A starting point that a version cannot read counts as none.

## Alternatives considered

- One profile for the collection: processes have different types and states.
- A list of what a person removed: it misses changes of a state category or a level, and every editor has to keep it up to date.
- Only the changes of a project on top of the process profile: smaller, but process profile changes would affect the project without asking.
- Profile format 3: version 0.8.0 refuses other formats, so people on it would lose the shared profile.

## Consequences

- Good: adomap can offer what is new and stay quiet about what a person removed.
- Good: old profiles load unchanged, and loading does not rewrite them.
- Bad: a profile takes up to about twice the space.
- Bad: when version 0.8.0 saves a profile, its starting point and level ids are lost. Profiles from presets and from older versions have none.
- Bad: detection sends one more request, for the backlog configuration without a team.
