-- MariaDB 11 mariadb-dump: one row per line after a bare INSERT header.
USE `shop`;
CREATE TABLE `items` (
  `id` int(11) NOT NULL,
  `note` text DEFAULT NULL
);
LOCK TABLES `items` WRITE;
INSERT INTO `items` VALUES
(1,'x),(y \' \\ \'q\' 1),('),
(2,'a;'),
(3,NULL);
INSERT INTO `items` VALUES
(4,'last');
UNLOCK TABLES;
CREATE TABLE `we``ird (t)` (`id` int, `s` varchar(20));
INSERT INTO `we``ird (t)` VALUES
(1,'),('),
(2,'\\'),
(3,NULL);
CREATE TABLE `bad` (`a` int);
INSERT INTO `bad` VALUES
(1,'ok'),
(2,(SELECT 1));
INSERT INTO `bad` VALUES
(3,'cut'),
CREATE TABLE `after` (`a` int);
INSERT INTO `after` VALUES
(1);
CREATE TABLE `cols` (`a` int, `b` int);
INSERT INTO `cols` (`a`, `b`) VALUES (1,2),(3,4);
INSERT INTO `cols` (`a`,`b`) VALUES (5,6);
CREATE TABLE `ign` (`a` int);
INSERT IGNORE INTO `ign` VALUES (1),(2);
REPLACE INTO `ign` VALUES (3);
