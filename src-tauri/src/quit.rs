use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogResult};

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Choice {
    Background,
    CancelJobs,
    Return,
}
#[derive(PartialEq, Debug)]
pub enum Decision {
    ConfirmDirty,
    ChooseJobs,
    Stay,
    Leave { cancel: bool, stop: bool },
}

// All quit paths (including the Dock) and workspace switches use these decisions.
// An adopted daemon remains owned by its CLI/MCP client on ordinary app exit.
pub fn decide(
    dirty: bool,
    active: bool,
    owned: bool,
    switch: bool,
    choice: Option<Choice>,
) -> Decision {
    if dirty {
        return Decision::ConfirmDirty;
    }
    if active {
        return match choice {
            None => Decision::ChooseJobs,
            Some(Choice::Return) => Decision::Stay,
            Some(Choice::Background) => Decision::Leave {
                cancel: false,
                stop: false,
            },
            Some(Choice::CancelJobs) => Decision::Leave {
                cancel: true,
                stop: owned || switch,
            },
        };
    }
    Decision::Leave {
        cancel: false,
        stop: owned || switch,
    }
}

pub fn confirm(app: &AppHandle, message: &str, yes: &str) -> bool {
    let result = app
        .dialog()
        .message(message)
        .title("ChromaScript")
        .buttons(MessageDialogButtons::OkCancelCustom(
            yes.into(),
            "返回".into(),
        ))
        .blocking_show_with_result();
    confirmed(result, yes)
}

fn confirmed(result: MessageDialogResult, yes: &str) -> bool {
    result == MessageDialogResult::Custom(yes.into()) || result == MessageDialogResult::Ok
}

pub fn job_choice(app: &AppHandle, switch: bool) -> Choice {
    prompt_job_choice(switch, |buttons| {
        app.dialog()
            .message("当前工作区有排队或运行中的任务。")
            .title("ChromaScript")
            .buttons(buttons)
            .blocking_show_with_result()
    })
}

fn prompt_job_choice(
    switch: bool,
    show: impl FnOnce(MessageDialogButtons) -> MessageDialogResult,
) -> Choice {
    let cancel = if switch {
        "取消任务并切换"
    } else {
        "取消任务并退出"
    };
    // AppKit gives Return to the first button. Keep the daemon alive by default.
    let result = show(MessageDialogButtons::YesNoCancelCustom(
        "后台继续".into(),
        cancel.into(),
        "返回".into(),
    ));
    match result {
        MessageDialogResult::Custom(name) if name == "后台继续" => Choice::Background,
        MessageDialogResult::Custom(name) if name == cancel => Choice::CancelJobs,
        _ => Choice::Return,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::jobs::{any_active, Job};
    use serde_json::json;

    #[test]
    fn dirty_active_and_ownership_matrix() {
        for (status, expect_prompt) in [
            (None, false),
            (Some("queued"), true),
            (Some("running"), true),
            (Some("completed"), false),
            (Some("failed"), false),
        ] {
            let items: Vec<Job> = status
                .into_iter()
                .map(|status| {
                    serde_json::from_value(json!({
                        "id": "fixture", "status": status, "kind": "frame",
                        "progress": 0.0, "scene_id": "fixture", "project_id": "fixture",
                    }))
                    .unwrap()
                })
                .collect();
            let active = any_active(&items);
            for dirty in [false, true] {
                for owned in [false, true] {
                    for switch in [false, true] {
                        let ask = decide(dirty, active, owned, switch, None);
                        if dirty {
                            assert_eq!(ask, Decision::ConfirmDirty);
                        } else if expect_prompt {
                            assert_eq!(ask, Decision::ChooseJobs);
                            assert_eq!(
                                decide(false, active, owned, switch, Some(Choice::Return)),
                                Decision::Stay
                            );
                            assert_eq!(
                                decide(false, active, owned, switch, Some(Choice::Background)),
                                Decision::Leave {
                                    cancel: false,
                                    stop: false
                                }
                            );
                            assert_eq!(
                                decide(false, active, owned, switch, Some(Choice::CancelJobs)),
                                Decision::Leave {
                                    cancel: true,
                                    stop: owned || switch
                                }
                            );
                        } else {
                            assert_eq!(
                                ask,
                                Decision::Leave {
                                    cancel: false,
                                    stop: owned || switch
                                }
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn dirty_confirmation_keeps_the_editor_on_return_or_dismissal() {
        let exit = "退出";
        assert!(confirmed(MessageDialogResult::Custom(exit.into()), exit));
        assert!(confirmed(MessageDialogResult::Ok, exit));
        assert!(!confirmed(MessageDialogResult::Custom("返回".into()), exit));
        assert!(!confirmed(MessageDialogResult::Cancel, exit));
    }

    #[test]
    fn background_is_default_and_cancel_or_return_follow_the_pressed_button() {
        for (switch, cancel_label) in [(false, "取消任务并退出"), (true, "取消任务并切换")]
        {
            for (pressed, expected) in [
                (0, Choice::Background),
                (1, Choice::CancelJobs),
                (2, Choice::Return),
            ] {
                let choice = prompt_job_choice(switch, |buttons| {
                    let MessageDialogButtons::YesNoCancelCustom(first, second, third) = buttons
                    else {
                        panic!("expected a three-button job dialog")
                    };
                    assert_eq!(
                        (first.as_str(), second.as_str(), third.as_str()),
                        ("后台继续", cancel_label, "返回")
                    );
                    MessageDialogResult::Custom([first, second, third][pressed].clone())
                });
                assert_eq!(choice, expected);
            }
            assert_eq!(
                prompt_job_choice(switch, |_| MessageDialogResult::Cancel),
                Choice::Return
            );
        }
    }
}
