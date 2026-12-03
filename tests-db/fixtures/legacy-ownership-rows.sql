-- Fictional rows with real relational constraints, one in every legacy table and 30 report dates.
-- No live corpus, environment, keys or provider calls. Parent IDs are selected only from this new fixture.
INSERT INTO active_topics(headline,domain,first_seen,last_updated) VALUES ('Fixture topic','test',date '2020-01-01',date '2020-01-02');
INSERT INTO auth_credentials(credential_id,rp_id,public_key) VALUES ('credential-fixture','example.invalid','fixture');
INSERT INTO auth_pin(pin_hash) VALUES ('not-a-real-hash');
INSERT INTO auth_sessions(id,expires_at) VALUES ('fixture-session','2020-01-02');
INSERT INTO brave_daily_usage(day,calls) VALUES ('2020-01-02',4);
INSERT INTO chat_conversations(title) VALUES ('Fixture conversation');
INSERT INTO chat_messages(conversation_id,role,content) SELECT id,'user','private fixture' FROM chat_conversations;
INSERT INTO contacts(identifier,locked) VALUES ('shared@example.invalid',true);
INSERT INTO context_builder_runs(mode) VALUES ('update');
INSERT INTO context_builder_indexed_items(run_id,source,item_id) SELECT id,'email','fixture-key' FROM context_builder_runs;
INSERT INTO context_corrections(target_kind,target_key,operation,statement,previous_state)
VALUES ('contact','shared@example.invalid','amend','fixture','{"saved":true}');
INSERT INTO daily_reports(report_date,full_report,report_json) SELECT date '2020-01-01' + d, 'fixture report ' || d,jsonb_build_object('day',d)
FROM generate_series(0,29) AS d;
INSERT INTO disabled_skills(skill_name) VALUES ('fixture-skill');
INSERT INTO email_accounts(label,host,account_user,password,is_news_account)
VALUES ('fixture-news','mail.example.invalid','example','fake-ciphertext',true);
INSERT INTO enabled_skills(skill_name) VALUES ('fixture-opt-in');
INSERT INTO raw_items(run_date,source_type,source_name,message_id,raw_content)
VALUES ('2020-01-02','web_news','news:world','fixture-news','mock older personalized coverage');
INSERT INTO extractions(raw_item_id,run_date,extracted_json,gate_passed,included_in_report)
SELECT id,run_date,'{"headline":"fixture"}',true,true FROM raw_items;
INSERT INTO feedback_events(extraction_id) SELECT id FROM extractions;
INSERT INTO ingest_drops(run_date,source_type,reason) VALUES ('2020-01-02','newsletter','ignored_sender');
INSERT INTO pipeline_runs(run_date,status) VALUES ('2020-01-02','completed');
INSERT INTO pipeline_run_steps(run_id,id,step,started_at) SELECT id,gen_random_uuid(),'fixture',now() FROM pipeline_runs;
INSERT INTO jev_decisions(run_id,task,subject_key,model,rubric_version,mode,status,state_hash,latency_ms)
SELECT id,'task','subject','mock-model','1','shadow','ok','fixture',0 FROM pipeline_runs;
INSERT INTO newsletter_sender_rules(match_kind,pattern,source_name) VALUES ('domain','example.invalid','fixture');
INSERT INTO notes(content,scope,source_key,deleted_at) VALUES ('old rule','personal','fixture-tombstone',now());
INSERT INTO note_loads(note_id,step,run_date) SELECT id,'fixture','2020-01-02' FROM notes;
INSERT INTO skill_executions(skill_name) VALUES ('fixture-skill');
INSERT INTO note_revisions(note_id,operation,changed_by,skill_execution_id,conversation_id)
SELECT n.id,'delete','user',s.id,c.id FROM notes n,skill_executions s,chat_conversations c;
INSERT INTO notification_reads(notification_key) VALUES ('fixture-status');
INSERT INTO prompt_versions(version,section,prompt_text) VALUES (1,'fixture','synthetic private baseline');
INSERT INTO push_subscriptions(endpoint,p256dh,auth) VALUES ('https://example.invalid/fixture','fixture','fixture');
INSERT INTO questions(kind,question,first_asked,last_asked) VALUES ('review','Fixture?','2020-01-01','2020-01-02');
INSERT INTO question_events(question_id,event) SELECT id,'asked' FROM questions;
INSERT INTO report_actions(run_date,kind,skill_name,parameters,preview,source_extraction_ids,skill_execution_id)
SELECT '2020-01-02','add_todo','fixture','{}','{}',array[e.id],s.id FROM extractions e,skill_executions s;
INSERT INTO report_audio(report_date,chapter_key,variant,audio,duration_ms,chars)
VALUES ('2020-01-02','chapter','voice',decode('abcd','hex'),500,10);
INSERT INTO rss_feeds(source_name,url) VALUES ('fixture','https://example.invalid/feed');
INSERT INTO run_candidates(run_id,extraction_id,raw_item_id,source_type,included_in_report,outcome)
SELECT r.id,e.id,e.raw_item_id,'web_news',true,'included' FROM pipeline_runs r,extractions e;
INSERT INTO source_daily_scores(source_name,run_date) VALUES ('fixture','2020-01-02');
INSERT INTO source_quality(source_name,unsubscribe_url) VALUES ('fixture','https://example.invalid/fixture-optout');
INSERT INTO user_settings(content_language) VALUES ('de');
